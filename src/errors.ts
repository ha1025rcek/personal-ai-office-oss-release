export class RoomError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
    /** Stable machine-readable reason, safe to show to API clients. */
    readonly code?: string,
  ) {
    super(message);
  }
}
