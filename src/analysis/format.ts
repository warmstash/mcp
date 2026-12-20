export function formatToolResponse(title: string, bullets: string[], data: unknown) {
  const md = [`## ${title}`, "", ...bullets.map((b) => `- ${b}`), "", "```json", JSON.stringify(data, null, 2), "```"].join("\n");
  return {
    content: [{ type: "text" as const, text: md }],
    structuredContent:
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : { result: data },
  };
}

export function formatToolError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}
