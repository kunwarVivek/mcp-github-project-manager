import { MCPContentType, type MCPSuccessResponse } from "../../domain/mcp-types";

function formatContent(data: unknown, contentType: MCPContentType): string {
  switch (contentType) {
    case MCPContentType.JSON:
      // Use compact JSON for MCP protocol compliance (single line)
      return JSON.stringify(data);

    case MCPContentType.TEXT:
      return String(data);

    case MCPContentType.MARKDOWN:
      if (typeof data === "string") return data;

      // Create a simple markdown representation for objects
      if (data && typeof data === "object") {
        if (Array.isArray(data)) {
          return data.map((item) => `- ${JSON.stringify(item)}`).join("\n");
        } else {
          return Object.entries(data)
            .map(([key, value]) => `### ${key}\n${JSON.stringify(value, null, 2)}`)
            .join("\n\n");
        }
      }

      return String(data);

    case MCPContentType.HTML:
      if (typeof data === "string") {
        // Check if it's already HTML
        if (data.trim().startsWith("<") && data.trim().endsWith(">")) {
          return data;
        }
        return `<pre>${data}</pre>`;
      }

      // Create a simple HTML representation for objects
      if (data && typeof data === "object") {
        if (Array.isArray(data)) {
          return `<ul>${data.map((item) => `<li>${JSON.stringify(item)}</li>`).join("")}</ul>`;
        } else {
          return `<div class="mcp-object">
            ${Object.entries(data)
              .map(
                ([key, value]) => `
                <div class="mcp-property">
                  <div class="mcp-key">${key}</div>
                  <div class="mcp-value"><pre>${JSON.stringify(value, null, 2)}</pre></div>
                </div>
              `
              )
              .join("")}
          </div>`;
        }
      }

      return `<pre>${String(data)}</pre>`;

    default:
      return String(data);
  }
}

function getTypeFromContentType(
  contentType: MCPContentType
): "text" | "json" | "markdown" | "html" {
  switch (contentType) {
    case MCPContentType.JSON:
      return "json";
    case MCPContentType.MARKDOWN:
      return "markdown";
    case MCPContentType.HTML:
      return "html";
    default:
      return "text";
  }
}

export const MCPResponseFormatter = {
  /**
   * Format data into MCP response format with proper content type handling
   */
  format(
    data: unknown,
    contentType: MCPContentType = MCPContentType.JSON,
    metadata?: Record<string, unknown>
  ): MCPSuccessResponse {
    // Convert the formatted content to string
    const formattedContent = formatContent(data, contentType);

    // Create a success response that matches the MCPSuccessResponse type
    return {
      version: "1.0",
      requestId: (metadata?.requestId as string) || `req-${Date.now()}`,
      status: "success",
      output: {
        content: formattedContent,
        format: {
          type: getTypeFromContentType(contentType),
        },
        context: metadata,
      },
    };
  },

  /**
   * Format data to markdown table (for structured data)
   */
  formatAsMarkdownTable<T extends Record<string, unknown>>(
    data: T[],
    options?: {
      title?: string;
      columns?: Array<{ key: keyof T; header: string }>;
    }
  ): string {
    if (data.length === 0) return "No data available";

    // Determine columns
    const columns =
      options?.columns ||
      Object.keys(data[0]).map((key) => ({
        key: key as keyof T,
        header: String(key),
      }));

    // Build header
    let markdown = options?.title ? `# ${options.title}\n\n` : "";

    // Build table header
    markdown += `| ${columns.map((col) => col.header).join(" | ")} |\n`;
    markdown += `| ${columns.map(() => "---").join(" | ")} |\n`;

    // Build table rows
    for (const row of data) {
      markdown += `| ${columns.map((col) => String(row[col.key] ?? "")).join(" | ")} |\n`;
    }

    return markdown;
  },

  /**
   * Format as rich HTML (with classes for styling)
   */
  formatAsRichHtml<T>(data: T, template: (data: T) => string): string {
    return template(data);
  },
};
