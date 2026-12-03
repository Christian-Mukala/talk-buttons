// Thin fetch wrapper for the contract's /api/* calls.
import { API_BASE } from "../config.js";

let token = null;
export function setToken(t) { token = t || null; }
export function getToken() { return token; }

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status; // 0 = could not reach the server
  }
}

export async function api(path, { method = "GET", body, timeout = 20000, keepalive = false } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(API_BASE + path, {
      method,
      headers: {
        "X-TB-Token": token || "",
        ...(body !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
      keepalive,
      signal: ctrl.signal
    });
  } catch (e) {
    throw new ApiError("offline", 0);
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* empty or non-JSON body */ }
  if (!res.ok) throw new ApiError((data && data.error) || "HTTP " + res.status, res.status);
  return data;
}
