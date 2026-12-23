import sharp from "sharp";

// アニメーションは1コマ目だけにする。LINEのFlex Messageの画像は1024x1024まで
export const toStillPng = (data: ArrayBuffer) =>
  sharp(data).resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true }).png().toBuffer();
