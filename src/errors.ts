export type BusinessErrorCode =
  | "INVALID_ARGUMENT"
  | "REPOSITORY_NOT_FOUND"
  | "REPOSITORY_NOT_ALLOWED"
  | "AGENT_NOT_FOUND"
  | "SKILL_NOT_FOUND"
  | "SVN_NOT_FOUND"
  | "SVN_UPDATE_FAILED"
  | "CLAUDE_NOT_FOUND"
  | "CLAUDE_UPSTREAM_BUSY"
  | "TOOL_TIMEOUT"
  | "RESULT_TOO_LARGE"
  | "REQUEST_CANCELLED"
  | "ANALYSIS_FAILED";

export class BusinessError extends Error {
  readonly code: BusinessErrorCode;
  readonly action: string;

  constructor(code: BusinessErrorCode, message: string, action: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BusinessError";
    this.code = code;
    this.action = action;
  }
}

export function toToolError(error: unknown): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  const businessError =
    error instanceof BusinessError
      ? error
      : new BusinessError(
          "ANALYSIS_FAILED",
          "代码分析过程失败。",
          "请稍后重试；若持续失败，请联系 MCP 服务维护者检查服务端日志。",
          { cause: error },
        );

  return {
    content: [
      {
        type: "text",
        text: `错误码：${businessError.code}\n错误：${businessError.message}\n建议：${businessError.action}`,
      },
    ],
    isError: true,
  };
}
