import { ApiError, apiRequest } from "../api/client";

/** Retry only the rejected pairing request after the existing session CSRF bootstrap. */
export async function requestBoardPairing<T>(base: string, isActive: () => boolean): Promise<T | undefined> {
  try {
    return await apiRequest<T>(`${base}/pairing`, { method: "POST", body: {} });
  } catch (cause) {
    if (!isActive()) return undefined;
    if (!(cause instanceof ApiError) || cause.status !== 403 || cause.code !== "CSRF_VALIDATION_FAILED") throw cause;
    await apiRequest("/auth/csrf");
    if (!isActive()) return undefined;
    return apiRequest<T>(`${base}/pairing`, { method: "POST", body: {} });
  }
}
