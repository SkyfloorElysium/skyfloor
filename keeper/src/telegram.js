import { readFileSync, renameSync, writeFileSync } from "node:fs";

// Telegram's Bot API, the two calls the alerts use. The token goes in the URL, so errors never repeat
// the URL.
export function telegram(token, f = fetch) {
  async function call(method, body) {
    const res = await f(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const out = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
    if (!out.ok) throw new Error(`Telegram ${method}: ${out.description}`);
    return out.result;
  }
  return {
    updates: (offset, timeout = 25) => call("getUpdates", { offset, timeout, allowed_updates: ["message"] }),
    send: (chat, text) => call("sendMessage", { chat_id: chat, text, link_preview_options: { is_disabled: true } }),
  };
}

// What has to survive a restart, as one JSON file, written whole so a crash never leaves half of it.
export function fileStore(path) {
  let data = {};
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // first start
  }
  let saved = JSON.stringify(data);
  return {
    data,
    save() {
      const now = JSON.stringify(data);
      if (now === saved) return;
      writeFileSync(path + ".tmp", now);
      renameSync(path + ".tmp", path);
      saved = now;
    },
  };
}
