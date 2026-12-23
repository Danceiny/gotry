/**
 * Stands in for the dsh CLI of a runtime that never finishes its initialize handshake (the boot-admission suite's
 * stuck tree). It is launched the way the SDK launches the real CLI and then answers nothing: what ends the wait is
 * the planner's own boot budget, and the worker reports `HARNESS_BOOT_TIMEOUT`. It exits when it is terminated.
 */
process.stdin.resume()
setInterval(() => undefined, 1_000)
