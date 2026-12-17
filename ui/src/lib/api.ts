export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export interface ApiClientOptions {
  getToken(): string | undefined;
  /** Called on every 401, before the error is thrown, with the `WWW-Authenticate` challenge. */
  onUnauthorized(challenge?: string | null): void;
  fetch?: typeof fetch;
  baseUrl?: string;
}

export interface ApiClient {
  get<T>(path: string, signal?: AbortSignal): Promise<T>;
  /** JSON body. */
  post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T>;
  delete<T>(path: string, signal?: AbortSignal): Promise<T>;
}

async function errorMessage(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const message = (body as { error: unknown }).error;
      if (typeof message === "string" && message !== "") return message;
    }
  } catch {
    /* not JSON */
  }
  return `${response.status} ${response.statusText}`.trim();
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const base = options.baseUrl ?? "";
  async function send<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body: unknown,
    signal?: AbortSignal
  ): Promise<T> {
    const token = options.getToken();
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        signal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: {
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ApiError(0, "Cannot reach the server.");
    }
    if (response.status === 401) {
      options.onUnauthorized(response.headers.get("WWW-Authenticate"));
      throw new ApiError(401, await errorMessage(response));
    }
    if (!response.ok) throw new ApiError(response.status, await errorMessage(response));
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
  return {
    get: (path, signal) => send("GET", path, undefined, signal),
    post: (path, body, signal) => send("POST", path, body ?? {}, signal),
    delete: (path, signal) => send("DELETE", path, undefined, signal),
  };
}
