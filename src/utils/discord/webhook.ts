import type { APIMessage } from "discord.js";

export type WebHookOptions = {
  token: string;
  baseUrl: string;
};

export type WebHookFile = { name: string; data: Buffer };

export const createDiscordWebHookClient = (webHookOptions: WebHookOptions) => {
  const { token, baseUrl } = webHookOptions;

  const send = async (body: { content?: string; username?: string; avatar_url?: string }, file?: WebHookFile) => {
    const formData = new FormData();
    formData.append("payload_json", JSON.stringify(body));
    if (file) {
      formData.append("files[0]", new Blob([new Uint8Array(file.data)]), file.name);
    }

    const response = await fetch(`${baseUrl}/${token}?wait=true`, {
      method: "POST",
      body: formData,
    });
    if (!response.ok) {
      throw new Error(`Failed to send message: ${response.status} ${response.statusText}`);
    }
    return (await response.json()) as APIMessage;
  };

  return { send };
};
