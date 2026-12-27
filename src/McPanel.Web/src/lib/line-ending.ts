export function lineEnding(text: string) {
  if (text.includes("\r\n")) return text.replaceAll("\r\n", "").includes("\n") ? "Mixed" : "CRLF"
  return text.includes("\r") ? "CR" : text.includes("\n") ? "LF" : "No line breaks"
}
