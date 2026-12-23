import type { messagingApi } from "@line/bot-sdk";

type FlexComponent = messagingApi.FlexComponent;
type FlexBox = messagingApi.FlexBox;

export type FlexMessage = { altText: string; contents: messagingApi.FlexBubble };

export type CardImage = { url: string; link: string; width?: number | null; height?: number | null };

export type CardQuote = { name: string; text: string; image?: string };

export type Card = {
  name: string;
  avatar: string;
  text: string;
  url: string;
  quote?: CardQuote;
  images: CardImage[];
  stickers: string[];
  files: { name: string; url: string }[];
};

const openUri = (uri: string): messagingApi.Action => ({ type: "uri", uri });

// spacingと入れ子のpaddingはLINEアプリの表示に反映されなかったため、空のboxで余白を作る
const blank = (size: Partial<FlexBox>): FlexBox => ({
  type: "box",
  layout: "vertical",
  contents: [{ type: "filler" }],
  flex: 0,
  ...size,
});
const gapX = (width: number) => blank({ width: `${width}px` });
const gapY = (height: number) => blank({ height: `${height}px` });

// LINEアプリはbodyの背景色を反映しないため、カードを覆う箱を後ろに敷く
const background: FlexBox = {
  type: "box",
  layout: "vertical",
  contents: [{ type: "filler" }],
  backgroundColor: "#313338",
  position: "absolute",
  offsetTop: "-13px",
  offsetBottom: "-13px",
  offsetStart: "-13px",
  offsetEnd: "-13px",
};

const square = (url: string, size: string, cornerRadius: string): FlexBox => ({
  type: "box",
  layout: "vertical",
  contents: [{ type: "image", url, size: "full", aspectMode: "cover", aspectRatio: "1:1" }],
  width: size,
  height: size,
  cornerRadius,
  flex: 0,
});

const createQuote = ({ name, text, image }: CardQuote): FlexBox => ({
  type: "box",
  layout: "horizontal",
  backgroundColor: "#1E1F22",
  cornerRadius: "6px",
  contents: [
    blank({ width: "3px", backgroundColor: "#5865F2" }),
    gapX(7),
    {
      type: "box",
      layout: "vertical",
      flex: 1,
      contents: [
        gapY(5),
        { type: "text", text: name, size: "xxs", weight: "bold", color: "#949CF7" },
        { type: "text", text, size: "xxs", color: "#B5BAC1", wrap: true, maxLines: 2 },
        gapY(5),
      ],
    },
    gapX(6),
    ...(image === undefined
      ? []
      : [
          {
            type: "box" as const,
            layout: "vertical" as const,
            contents: [{ type: "filler" as const }, square(image, "32px", "4px"), { type: "filler" as const }],
            width: "32px",
            flex: 0,
          },
          gapX(6),
        ]),
  ],
});

const createLink = (text: string, uri: string): FlexComponent => ({
  type: "text",
  text,
  size: "xs",
  color: "#00A8FC",
  decoration: "underline",
  action: openUri(uri),
});

const createText = (text: string): FlexComponent[] =>
  text
    .split(/<?(https?:\/\/[^\s<>]+)>?/)
    .map((part, i) => ({ part: part.trim(), isUrl: i % 2 === 1 }))
    .filter(({ part }) => part.length > 0)
    .map(({ part, isUrl }) =>
      isUrl
        ? createLink(part, new URL(part).href)
        : { type: "text", text: part, size: "xs", color: "#DBDEE1", wrap: true },
    );

const createImage = ({ url, link, width, height }: CardImage): FlexBox => ({
  type: "box",
  layout: "vertical",
  cornerRadius: "6px",
  action: openUri(link),
  contents: [
    {
      type: "image",
      url,
      size: "full",
      aspectMode: "cover",
      // 高さは幅の3倍まで
      aspectRatio: width && height ? `${width}:${Math.min(height, width * 3)}` : "1:1",
    },
  ],
});

const createSticker = (url: string): FlexComponent => ({
  type: "image",
  url,
  size: "120px",
  align: "start",
  aspectMode: "fit",
  aspectRatio: "1:1",
});

export const createCard = ({ name, avatar, text, url, quote, images, stickers, files }: Card): FlexMessage => {
  const jump = new URL(url);
  jump.searchParams.set("openExternalBrowser", "1");

  const rows = [
    ...(quote === undefined ? [] : [createQuote(quote)]),
    ...createText(text),
    ...files.map((file) => createLink(file.name, file.url)),
    ...images.map(createImage),
    ...stickers.map(createSticker),
  ];

  const label = images.length > 0 ? "画像" : stickers.length > 0 ? "スタンプ" : "ファイル";

  return {
    altText: `${name}: ${text || label}`.slice(0, 400),
    contents: {
      type: "bubble",
      size: "kilo",
      body: {
        type: "box",
        layout: "vertical",
        action: openUri(jump.href),
        contents: [
          gapY(3), // 先頭の要素はabsoluteにできない
          background,
          // bodyの余白(13px)は変えられないため、アイコンと名前を上の余白に、本文を下の余白に重ねて低くする
          { ...square(avatar, "26px", "13px"), position: "absolute", offsetTop: "7px", offsetStart: "8px" },
          {
            type: "box",
            layout: "vertical",
            contents: [{ type: "text", text: name, size: "xxs", weight: "bold", color: "#F2F3F5" }],
            position: "absolute",
            offsetTop: "7px",
            offsetStart: "41px",
            offsetEnd: "13px",
          },
          {
            type: "box",
            layout: "horizontal",
            position: "relative",
            offsetTop: "6px",
            contents: [
              gapX(28),
              {
                type: "box",
                layout: "vertical",
                flex: 1,
                contents: rows.flatMap((row, i) => (i === 0 ? [row] : [gapY(4), row])),
              },
            ],
          },
        ],
      },
    },
  };
};
