import {
  type Attachment,
  Events,
  escapeMarkdown,
  GatewayIntentBits,
  type Message,
  messageLink,
  type Sticker,
  StickerFormatType,
} from "discord.js";
import pino from "pino";
import { z } from "zod";
import { createDatabase } from "./db/client.js";
import type { StoredAttachment, StoredMessage, sentMessages } from "./db/schema.js";
import { createDiscordClient, getUrl } from "./utils/discord/discord.js";
import { toSummary } from "./utils/discord/utils.js";
import { createDiscordWebHookClient } from "./utils/discord/webhook.js";
import { getEnv, zBoolean } from "./utils/env.js";
import { toStillPng } from "./utils/image.js";
import { type CardQuote, createCard } from "./utils/line/flex.js";
import { createLineClient, getSentAt, getSourceId } from "./utils/line/line.js";
import { getSticker } from "./utils/line/sticker.js";
import { createLineNotifyClient } from "./utils/line/webhook.js";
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

// LINEに送ったメッセージのIDは分からないため、送った時刻が一番近いものを引用元とする
const QUOTE_TOLERANCE = 5000;

const sendToLine = async (send: () => Promise<void>, record: Omit<typeof sentMessages.$inferInsert, "sentAt">) => {
  await send();
  await database.saveSentMessage({ sentAt: Date.now(), ...record }).catch(ignoreError);
};

const pushMessage = async (text: string) => {
  const sent = await discordPush.send({ content: text }).catch(ignoreError);
  await sendToLine(() => linePush.sendMessage(text), {
    name: "通知",
    message: { text, attachments: [] },
    discordChannelId: sent?.channel_id,
    discordMessageId: sent?.id,
  }).catch(ignoreError);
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

const attachmentLabels = {
  image: "画像",
  video: "動画",
  audio: "音声",
  file: "ファイル",
  sticker: "スタンプ",
} satisfies Record<StoredAttachment["type"], string>;

// Discordの返信表示に似せて、小さい文字の1行にする
const toReplyLine = async (quotedMessageId: string) => {
  const quoted =
    (await database.getLineMessage(quotedMessageId)) ??
    (await database.getSentMessage(getSentAt(quotedMessageId), QUOTE_TOLERANCE));
  if (quoted === undefined) return "-# ╭ 不明なメッセージ";
  const { text = "", attachments } = quoted.message;
  const summary = [
    escapeMarkdown(toSummary(text)).replace(/https?:\/\/[^\s<>]+/g, "<$&>"),
    ...attachments.map(({ type, url }) => `[${attachmentLabels[type]}](<${url}>)`),
  ]
    .filter(Boolean)
    .join(" ");
  const url = await getDiscordUrl(quoted.discordChannelId, quoted.discordMessageId).catch(ignoreError);
  const jump = url ? ` [↗](<${url}>)` : "";
  return `-# ╭ **${escapeMarkdown(quoted.name)}** ${summary}${jump}`;
};

const getDiscordUrl = async (channelId: string | null, id: string | null) => {
  if (channelId === null || id === null) return undefined;
  const channel = await discordClient.client.channels.fetch(channelId);
  return channel && !channel.isDMBased() ? messageLink(channelId, id, channel.guildId) : undefined;
};

const DISCORD_FILE_LIMIT = 10 * 1024 * 1024;

const forwardToDiscord = async (
  event: { id: string; quotedMessageId?: string },
  profile: { displayName: string; pictureUrl?: string },
  message: StoredMessage,
  data?: Buffer,
) => {
  const reply = event.quotedMessageId === undefined ? undefined : await toReplyLine(event.quotedMessageId);
  const send = (lines: (string | undefined)[], file?: { name: string; data: Buffer }) =>
    discordPush.send(
      { content: lines.filter(Boolean).join("\n"), username: profile.displayName, avatar_url: profile.pictureUrl },
      file,
    );

  const { text, attachments } = message;
  const [attachment] = attachments;
  const attached =
    data && attachment && data.length <= DISCORD_FILE_LIMIT
      ? await send([reply, text], { name: attachment.name, data }).catch(ignoreError)
      : undefined;
  const sent = attached ?? (await send([reply, text, ...attachments.map(({ url }) => url)]).catch(ignoreError));
  await database
    .saveLineMessage({
      id: event.id,
      name: profile.displayName,
      message,
      discordChannelId: sent?.channel_id,
      discordMessageId: sent?.id,
    })
    .catch(ignoreError);
};

// LINEに来たメッセージをDiscordに転送
lineClient.client.on("text", async ({ body, event }) => {
  logger.info(`Received message: ${event.text}`);
  if (getSourceId(body) !== env.LINE_SYNCHRONIZE_CHAT_CHANNEL_ID) return;
  const profile = await lineClient.getProfile(body.source);
  await forwardToDiscord(event, profile, { text: event.text, attachments: [] });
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
  const text = event.text && `[${event.text}]`;
  await forwardToDiscord(
    event,
    profile,
    { text, attachments: [{ type: "sticker", name: dir.name, url: dir.url }] },
    data,
  );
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
  await forwardToDiscord({ id: event.id }, profile, { attachments: [{ type: event.type, name, url: dir.url }] }, data);
});

const attachmentPath = (attachment: Attachment) => {
  const s = attachment.name.split(".");
  const ext = s.length === 1 ? "" : `.${s.slice(-1)[0]}`;
  return storage.path(`${dateFormat("YYYY-MM")}/${attachment.id}${ext}`);
};

// LINEのカードはGIFを表示できないため、静止画を別に保存する
const saveGifPreview = async (attachment: Attachment, data: ArrayBuffer) => {
  const dir = storage.path(`${dateFormat("YYYY-MM")}/${attachment.id}.preview.png`);
  await dir.putFileContents(await toStillPng(data));
  return dir.url;
};

const saveSticker = async (sticker: Sticker) => {
  const dir = storage.path(`sticker/discord/${sticker.id}.png`);
  if (!(await dir.exists())) {
    await dir.putFileContents(await toStillPng(await getUrl(sticker.url)));
  }
  return dir.url;
};

const isCardImage = (attachment: Attachment) =>
  ["image/png", "image/jpeg", "image/webp"].includes(attachment.contentType ?? "");

const getDisplayName = (message: Message) => message.member?.displayName ?? message.author.displayName;

const getAttachmentType = (attachment: Attachment): StoredAttachment["type"] => {
  if (isCardImage(attachment) || attachment.contentType === "image/gif") return "image";
  if (attachment.contentType?.startsWith("video/")) return "video";
  if (attachment.contentType?.startsWith("audio/")) return "audio";
  return "file";
};

const toCardQuote = async (message: Message): Promise<CardQuote> => {
  const stored = await database.getMessageByDiscordId(message.id);
  const { text, attachments } = stored?.message ?? { text: message.cleanContent, attachments: [] };
  const image = attachments.find(({ type }) => type === "image" || type === "sticker");
  return {
    name: getDisplayName(message),
    text: toSummary(text ?? "") || attachmentLabels[attachments[0]?.type ?? "file"],
    image: image?.preview ?? image?.url,
  };
};

// Discordから来たメッセージをLINEに転送
discordClient.client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (env.DISCORD_SYNCHRONIZE_CHAT_GUILD_ID && env.DISCORD_SYNCHRONIZE_CHAT_GUILD_ID !== message.guildId) return;
  if (env.DISCORD_SYNCHRONIZE_CHAT_CHANNEL_ID && env.DISCORD_SYNCHRONIZE_CHAT_CHANNEL_ID !== message.channelId) return;
  if (message.cleanContent.length === 0 && message.attachments.size === 0 && message.stickers.size === 0) return;

  const files = await Promise.all(
    message.attachments.map(async (attachment) => {
      const results = await getUrl(attachment.proxyURL);
      const dir = attachmentPath(attachment);
      await dir.putFileContents(Buffer.from(results)).catch(ignoreError);
      const preview =
        attachment.contentType === "image/gif"
          ? await saveGifPreview(attachment, results).catch(ignoreError)
          : isCardImage(attachment)
            ? dir.url
            : undefined;
      return { attachment, url: dir.url, preview };
    }),
  );
  const stickers = await Promise.all(
    message.stickers.map(async (sticker) => ({
      sticker,
      // LottieはJSONのアニメーションで、画像がない
      url: sticker.format === StickerFormatType.Lottie ? undefined : await saveSticker(sticker).catch(ignoreError),
    })),
  );
  const text = [
    message.cleanContent,
    ...stickers.filter(({ url }) => url === undefined).map(({ sticker }) => `[スタンプ: ${sticker.name}]`),
  ]
    .filter(Boolean)
    .join("\n");

  const ref = message.reference ? await message.fetchReference().catch(ignoreError) : undefined;
  const record = {
    name: getDisplayName(message),
    message: {
      text,
      attachments: [
        ...files.map(({ attachment, url, preview }) => ({
          type: getAttachmentType(attachment),
          name: attachment.name,
          url,
          preview,
        })),
        ...stickers.flatMap(({ sticker, url }) =>
          url === undefined ? [] : [{ type: "sticker" as const, name: sticker.name, url }],
        ),
      ],
    },
    discordChannelId: message.channelId,
    discordMessageId: message.id,
  };

  try {
    const card = createCard({
      name: getDisplayName(message),
      avatar: (message.member ?? message.author).displayAvatarURL({ extension: "png", size: 128 }),
      text,
      url: message.url,
      quote: ref && (await toCardQuote(ref)),
      images: files.flatMap(({ attachment, url, preview }) =>
        preview === undefined ? [] : [{ url: preview, link: url, width: attachment.width, height: attachment.height }],
      ),
      stickers: stickers.flatMap(({ url }) => url ?? []),
      files: files
        .filter(({ preview }) => preview === undefined)
        .map(({ attachment, url }) => ({ name: attachment.name, url })),
    });
    await sendToLine(() => linePush.sendFlex(card), record);
  } catch (error) {
    ignoreError(error);
    const plain = [
      `${message.author.username}>>${text}`,
      ...files.map(({ url }) => url),
      ...stickers.flatMap(({ url }) => url ?? []),
    ].join("\n");
    const quote = ref && toSummary(`${ref.author.username}>>${ref.cleanContent}`);
    await sendToLine(() => linePush.sendMessage(quote ? `${quote}\n[返信]${plain}` : plain), record).catch(ignoreError);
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
      await database
        .saveLineMessage({ id, name: botInfo.displayName, message: { text: urls.join("\n"), attachments: [] } })
        .catch(ignoreError);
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
