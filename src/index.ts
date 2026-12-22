import { setTimeout } from "node:timers/promises";
import { type Attachment, Events, escapeMarkdown, GatewayIntentBits, type Message, messageLink } from "discord.js";
import pino from "pino";
import { z } from "zod";
import { createDatabase } from "./db/client.js";
import { createDiscordClient, getUrl } from "./utils/discord/discord.js";
import { toSummary } from "./utils/discord/utils.js";
import { createDiscordWebHookClient, type WebHookFile } from "./utils/discord/webhook.js";
import { getEnv, zBoolean } from "./utils/env.js";
import { type CardQuote, createCard } from "./utils/line/flex.js";
import { createLineClient, getSentAt, getSourceId } from "./utils/line/line.js";
import { getSticker } from "./utils/line/sticker.js";
import { createLineNotifyClient } from "./utils/line/webhook.js";
import { createMutex } from "./utils/mutex.js";
import { createWebdavClient, dateFormat, streamToBuffer } from "./utils/storage/storage.js";
import { createTwitterClient, getUserName } from "./utils/twitter/twitter.js";
import { tweetNormalize } from "./utils/twitter.js";

const env = await getEnv(
  z.object({
    LOG_LEVEL: z.string().default("info"),
    BOT_SEND_READY_MESSAGE: zBoolean().default(false),

    LINE_BOT_CHANNEL_ACCESS_TOKEN: z.string(),
    LINE_BOT_CHANNEL_SECRET: z.string(),
    LINE_BOT_PORT: z.coerce.number().default(8080),
    LINE_BOT_ROUTE: z.string().default("/webhook"),
    LINE_PUSH_TOKEN: z.string(),
    LINE_PUSH_BASE_URL: z.string().default("https://notify-api.line.me/api/notify"),

    WEBDAV_URL: z.string(),
    WEBDAV_USERNAME: z.string(),
    WEBDAV_PASSWORD: z.string(),
    WEBDAV_BASE_PATH: z.string().default("/"),
    WEBDAV_SHARE_BASE_URL: z.string(),

    DATABASE_FILE: z.string().default("data/private_bot.db"),

    TWITTER_COOKIE_FILE: z.string().default("cookie.json"),

    DISCORD_BOT_TOKEN: z.string(),
    DISCORD_PUSH_TOKEN: z.string(),
    DISCORD_PUSH_BASE_URL: z.string().default("https://discordapp.com/api/webhooks"),
    DISCORD_SYNCHRONIZE_CHAT_CHANNEL_ID: z.string().optional(),
    DISCORD_SYNCHRONIZE_CHAT_GUILD_ID: z.string().optional(),
    DISCORD_SYNCHRONIZE_VOICE_CHANNEL_ID: z.string().optional(),
    DISCORD_SYNCHRONIZE_VOICE_GUILD_ID: z.string().optional(),
    DISCORD_SET_PRESENCE_ACTIVITIES_NAME: z.string().default("bot"),
    DISCORD_SET_PRESENCE_ACTIVITIES_URL: z.string().default("https://example.com"),

    LINE_SYNCHRONIZE_CHAT_CHANNEL_ID: z.string(),
  }),
);

const logger = pino({
  level: env.LOG_LEVEL,
  transport: {
    target: "pino-pretty",
    options: {
      colorize: true,
    },
  },
});

const database = await createDatabase(env.DATABASE_FILE);

const discordClient = await createDiscordClient(
  {
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
    ],
  },
  env.DISCORD_BOT_TOKEN,
);

const lineClient = await createLineClient(
  {
    channelAccessToken: env.LINE_BOT_CHANNEL_ACCESS_TOKEN,
    channelSecret: env.LINE_BOT_CHANNEL_SECRET,
  },
  {
    port: env.LINE_BOT_PORT,
    route: env.LINE_BOT_ROUTE,
  },
);
const botInfo = await lineClient.api.getBotInfo();
const linePush = createLineNotifyClient({
  token: env.LINE_PUSH_TOKEN,
  baseUrl: env.LINE_PUSH_BASE_URL,
});

const discordPush = createDiscordWebHookClient({
  token: env.DISCORD_PUSH_TOKEN,
  baseUrl: env.DISCORD_PUSH_BASE_URL,
});

const storage = createWebdavClient({
  url: env.WEBDAV_URL,
  username: env.WEBDAV_USERNAME,
  password: env.WEBDAV_PASSWORD,
  basePath: env.WEBDAV_BASE_PATH,
  baseShareUrl: env.WEBDAV_SHARE_BASE_URL,
});

const twitterClient = await createTwitterClient(env.TWITTER_COOKIE_FILE);

const ignoreError = (error: unknown): undefined => {
  logger.error(error);
};

// LINEに送ったメッセージのIDは分からないため、送った時刻で引用元を探す。見分けられるように間隔を空ける
const SEND_INTERVAL = 1000;
const lineMutex = createMutex(1);
let lastSentAt = 0;

const sendToLine = (send: () => Promise<void>, record: { name: string; message: string; discordUrl?: string }) =>
  lineMutex.runExclusive(async () => {
    await setTimeout(Math.max(0, lastSentAt + SEND_INTERVAL - Date.now()));
    await send();
    lastSentAt = Date.now();
    await database.saveSentMessage({ sentAt: lastSentAt, ...record }).catch(ignoreError);
  });

const pushMessage = async (text: string) => {
  const sent = await discordPush.send({ content: text }).catch(ignoreError);
  const discordUrl = sent && (await getDiscordUrl(sent.channel_id, sent.id).catch(ignoreError));
  await sendToLine(() => linePush.sendMessage(text), { name: "通知", message: text, discordUrl }).catch(ignoreError);
};

if (env.BOT_SEND_READY_MESSAGE) {
  await linePush.sendMessage("Ready").catch(ignoreError);
  await discordPush.send({ content: "Ready" }).catch(ignoreError);
}
logger.info("Ready");

lineClient.client.on("error", (error) => {
  logger.error(error);
});
discordClient.client.on("error", (error) => {
  logger.error(error);
});

lineClient.app.get("/health", (_, c) => {
  const ready = discordClient.client.isReady();
  const wsPing = discordClient.client.ws.ping;
  const body = { ready, wsPing };
  return c.status(ready ? 200 : 503).json(body);
});

discordClient.client.user?.setPresence({
  status: "online",
  activities: [
    {
      name: env.DISCORD_SET_PRESENCE_ACTIVITIES_NAME,
      url: env.DISCORD_SET_PRESENCE_ACTIVITIES_URL,
    },
  ],
});

const isStored = (line: string) => line.startsWith(`${env.WEBDAV_SHARE_BASE_URL}/`);

const getStoredLabel = (url: string) => {
  if (url.startsWith(storage.path("sticker/").url)) return "スタンプ";
  switch (url.split(".").pop()) {
    case "jpg":
    case "jpeg":
    case "png":
    case "webp":
      return "画像";
    case "mp3":
      return "音声";
    case "mp4":
      return "動画";
    default:
      return "ファイル";
  }
};

// Discordの返信表示に似せて、小さい文字の1行にする
const toReplyLine = async (quotedMessageId: string) => {
  const quoted =
    (await database.getLineMessage(quotedMessageId)) ??
    (await database.getSentMessage(getSentAt(quotedMessageId), SEND_INTERVAL));
  if (quoted === undefined) return "-# ╭ 不明なメッセージ";
  const stored = quoted.message.split("\n").find(isStored);
  const text = stored
    ? `[${getStoredLabel(stored)}](<${stored}>)`
    : escapeMarkdown(toSummary(quoted.message)).replace(/https?:\/\/[^\s<>]+/g, "<$&>");
  const jump = quoted.discordUrl ? ` [↗](<${quoted.discordUrl}>)` : "";
  return `-# ╭ **${escapeMarkdown(quoted.name)}** ${text}${jump}`;
};

const getDiscordUrl = async (channelId: string, id: string) => {
  const channel = await discordClient.client.channels.fetch(channelId);
  return channel && !channel.isDMBased() ? messageLink(channelId, id, channel.guildId) : undefined;
};

const DISCORD_FILE_LIMIT = 10 * 1024 * 1024;

const forwardToDiscord = async (
  event: { id: string; quotedMessageId?: string },
  profile: { displayName: string; pictureUrl?: string },
  message: string,
  file?: WebHookFile,
) => {
  const reply = event.quotedMessageId === undefined ? [] : [await toReplyLine(event.quotedMessageId)];
  const send = (lines: string[], file?: WebHookFile) =>
    discordPush.send(
      { content: [...reply, ...lines].join("\n"), username: profile.displayName, avatar_url: profile.pictureUrl },
      file,
    );

  const lines = message.split("\n");
  const attached =
    file && file.data.length <= DISCORD_FILE_LIMIT
      ? await send(
          lines.filter((line) => !isStored(line)),
          file,
        ).catch(ignoreError)
      : undefined;
  const sent = attached ?? (await send(lines).catch(ignoreError));
  const discordUrl = sent && (await getDiscordUrl(sent.channel_id, sent.id).catch(ignoreError));
  await database.saveLineMessage({ id: event.id, name: profile.displayName, message, discordUrl }).catch(ignoreError);
};

// LINEに来たメッセージをDiscordに転送
lineClient.client.on("text", async ({ body, event }) => {
  logger.info(`Received message: ${event.text}`);
  if (getSourceId(body) !== env.LINE_SYNCHRONIZE_CHAT_CHANNEL_ID) return;
  const profile = await lineClient.getProfile(body.source);
  await forwardToDiscord(event, profile, event.text);
});

// LINEに来たスタンプをDiscordに転送
lineClient.client.on("sticker", async ({ body, event }) => {
  if (getSourceId(body) !== env.LINE_SYNCHRONIZE_CHAT_CHANNEL_ID) return;
  const { stickerId } = event;
  const dir = storage.path(`sticker/${stickerId}.png`);
  const data = Buffer.from(await getSticker(stickerId));
  if (!(await dir.exists())) {
    await dir.putFileContents(data).catch(ignoreError);
  }

  const profile = await lineClient.getProfile(body.source);
  const message = event.text === undefined ? dir.url : `[${event.text}]\n${dir.url}`;
  await forwardToDiscord(event, profile, message, { name: dir.name, data });
});

// LINEに来たコンテンツをDiscordに転送
lineClient.client.on("hasContents", async ({ body, event }) => {
  if (getSourceId(body) !== env.LINE_SYNCHRONIZE_CHAT_CHANNEL_ID) return;
  const extension = (() => {
    switch (event.type) {
      case "image":
        return "jpg";
      case "audio":
        return "mp3";
      case "video":
        return "mp4";
      case "file":
        return event.fileName.split(".").slice(-1)[0];
    }
  })();
  const dir = storage.path(`${dateFormat("YYYY-MM")}/${event.id}.${extension}`);
  const readableStream = await lineClient.blob.getMessageContent(event.id);
  const data = await streamToBuffer(readableStream);
  await dir.putFileContents(data).catch(ignoreError);
  const profile = await lineClient.getProfile(body.source);
  const name = event.type === "file" ? event.fileName : dir.name;
  await forwardToDiscord({ id: event.id }, profile, dir.url, { name, data });
});

const attachmentPath = (attachment: Attachment, date?: Date) => {
  const s = attachment.name.split(".");
  const ext = s.length === 1 ? "" : `.${s.slice(-1)[0]}`;
  return storage.path(`${dateFormat("YYYY-MM", date)}/${attachment.id}${ext}`);
};

const isCardImage = (attachment: Attachment) =>
  ["image/png", "image/jpeg", "image/webp"].includes(attachment.contentType ?? "");

const getDisplayName = (message: Message) => message.member?.displayName ?? message.author.displayName;

const toCardQuote = async (message: Message): Promise<CardQuote> => {
  const stored = await database.getLineMessageByDiscordUrl(message.url);
  const lines = (stored?.message ?? message.cleanContent).split("\n").filter((line) => !/^(> |-# ╭ )/.test(line));
  const text = lines.filter((line) => !isStored(line)).join(" ");

  const storedImage = lines.find((line) => isStored(line) && /\.(jpg|png)$/.test(line));
  const attachment = message.attachments.find(isCardImage);
  const attached = attachment && attachmentPath(attachment, message.createdAt);
  const image = attached && (await attached.exists()) ? attached.url : storedImage;

  return {
    name: getDisplayName(message),
    text: toSummary(text) || (image || attachment ? "画像" : "ファイル"),
    image,
  };
};

// Discordから来たメッセージをLINEに転送
discordClient.client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (env.DISCORD_SYNCHRONIZE_CHAT_GUILD_ID && env.DISCORD_SYNCHRONIZE_CHAT_GUILD_ID !== message.guildId) return;
  if (env.DISCORD_SYNCHRONIZE_CHAT_CHANNEL_ID && env.DISCORD_SYNCHRONIZE_CHAT_CHANNEL_ID !== message.channelId) return;
  if (message.cleanContent.length === 0 && message.attachments.size === 0) return;

  const files = await Promise.all(
    message.attachments.map(async (attachment) => {
      const results = await getUrl(attachment.proxyURL);
      const dir = attachmentPath(attachment);
      await dir.putFileContents(Buffer.from(results)).catch(ignoreError);
      return { attachment, url: dir.url };
    }),
  );

  const ref = message.reference ? await message.fetchReference().catch(ignoreError) : undefined;
  const record = {
    name: getDisplayName(message),
    message: message.cleanContent || files.map(({ url }) => url).join("\n"),
    discordUrl: message.url,
  };

  try {
    const card = createCard({
      name: getDisplayName(message),
      avatar: (message.member ?? message.author).displayAvatarURL({ extension: "png", size: 128 }),
      text: message.cleanContent,
      url: message.url,
      quote: ref && (await toCardQuote(ref)),
      images: files
        .filter(({ attachment }) => isCardImage(attachment))
        .map(({ attachment, url }) => ({ url, width: attachment.width, height: attachment.height })),
      files: files
        .filter(({ attachment }) => !isCardImage(attachment))
        .map(({ attachment, url }) => ({ name: attachment.name, url })),
    });
    await sendToLine(() => linePush.sendFlex(card), record);
  } catch (error) {
    ignoreError(error);
    const text = [`${message.author.username}>>${message.cleanContent}`, ...files.map(({ url }) => url)].join("\n");
    const quote = ref && toSummary(`${ref.author.username}>>${ref.cleanContent}`);
    await sendToLine(() => linePush.sendMessage(quote ? `${quote}\n[返信]${text}` : text), record).catch(ignoreError);
  }
});

// Discordのボイスチャットの状態変化をLINEに転送
discordClient.client.on(Events.VoiceStateUpdate, async (before, after) => {
  const member = before.member ?? after.member;
  const channel = before.channel ?? after.channel;
  const guild = before.guild ?? after.guild;
  if (!member || !channel || !guild) return;
  if (member.user.bot) return;
  if (env.DISCORD_SYNCHRONIZE_VOICE_GUILD_ID && env.DISCORD_SYNCHRONIZE_VOICE_GUILD_ID !== guild.id) return;
  if (env.DISCORD_SYNCHRONIZE_VOICE_CHANNEL_ID && env.DISCORD_SYNCHRONIZE_VOICE_CHANNEL_ID !== channel.id) return;
  if (after.channelId === before.channelId) return;
  const members = channel.members.filter((e) => !e.user.bot);

  if (before.channel && after.channel) {
    const text = `${member.user.tag}が${before.channel.name}から${after.channel.name}に移動しました`;
    await pushMessage(text).catch(ignoreError);
  } else if (before.channel) {
    const text = `${member.user.tag}が${before.channel.name}から退出しました`;
    if (members.size === 0) {
      await pushMessage(`[通話が終了しました]\n${text}`).catch(ignoreError);
    } else {
      await pushMessage(text).catch(ignoreError);
    }
  } else if (after.channel) {
    const text = `${member.user.tag}が${after.channel.name}に参加しました`;
    if (members.size === 1) {
      await pushMessage(`[通話が開始しました]\n${text}`).catch(ignoreError);
    } else {
      await pushMessage(text).catch(ignoreError);
    }
  }
});

// LINEに来たツイートの詳細を表示する
lineClient.client.on("text", async ({ body, event }) => {
  if (getSourceId(body) !== env.LINE_SYNCHRONIZE_CHAT_CHANNEL_ID) return;
  const responses = await twitterClient.fromText(event.text);
  const text: string[] = [];
  const urls: string[] = [];

  for (const [id, response] of responses) {
    const tweet = response.data.data.find((e) => e.tweet.restId === id[2]);
    if (tweet === undefined) continue;
    for (const parent of response.data.data.slice(0, response.data.data.indexOf(tweet))) {
      text.push(getUserName(parent.user));
      text.push(tweetNormalize(parent.tweet));
      text.push("----------");
    }
    if (tweet.quoted) {
      text.push(getUserName(tweet.quoted.user));
      text.push(tweetNormalize(tweet.quoted.tweet));
      text.push("----------");
    }
    text.push(getUserName(tweet.user));
    text.push(tweetNormalize(tweet.tweet));
    urls.push(id[0]);
  }

  if (text.length > 0 && body.replyToken) {
    const reply = await lineClient.api
      .replyMessage({ replyToken: body.replyToken, messages: [{ type: "text", text: text.join("\n") }] })
      .catch(ignoreError);
    for (const { id } of reply?.sentMessages ?? []) {
      await database.saveLineMessage({ id, name: botInfo.displayName, message: urls.join("\n") }).catch(ignoreError);
    }
  }
});

// デバッグ用
lineClient.client.on("text", async ({ body, event }) => {
  const replyToken = body.replyToken;
  if (replyToken == null) return;

  if (event.text === "/receive") {
    lineClient.client.once("all", async ({ body }) => {
      await lineClient.api
        .replyMessage({
          replyToken: replyToken,
          messages: [
            {
              type: "text",
              text: JSON.stringify(body, null, 2),
            },
          ],
        })
        .catch(ignoreError);
    });
  }
});
