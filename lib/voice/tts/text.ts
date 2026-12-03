function stripInlineMarkdown(text: string): string {
  return text
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]\(\s*\/api\/v1\/files\/[^)]*\.(?:wav|mp3|ogg|webm|m4a)[^)]*\)/gi, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

export function plainTextForTts(content: unknown): string {
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === "object" && "type" in part) {
        const p = part as { type: string; text?: string };
        if (p.type === "text" && typeof p.text === "string") text += `${p.text}\n`;
      }
    }
  }
  text = stripInlineMarkdown(text
    .replace(/<refs>[\s\S]*?<\/refs>/gi, " ")
    .replace(/```[\s\S]*?```/g, " [code] "))
    .replace(/[#>*_~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 5000 ? text.slice(0, 5000) : text;
}

export function cleanSpeechChunk(raw: string): string {
  const text = stripInlineMarkdown(raw.replace(/<refs>[\s\S]*?<\/refs>/gi, " "))
    .replace(/^[ \t]*\|.*$/gm, " ")
    .replace(/[#>*_~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /[a-z0-9]/i.test(text) ? text : "";
}
