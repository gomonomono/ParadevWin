import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const WINDOWS_PIPE_PREFIX = /^\\\\[.?]\\pipe\\/i;

export function isWindowsPipePath(socketPath: string): boolean {
	return WINDOWS_PIPE_PREFIX.test(socketPath);
}

// Node on Windows cannot listen on a file path, only on a named pipe.
export function toIpcPath(
	socketPath: string,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform !== "win32" || isWindowsPipePath(socketPath)) return socketPath;
	const id = createHash("sha256")
		.update(resolve(socketPath).toLowerCase())
		.digest("hex")
		.slice(0, 24);
	return `\\\\.\\pipe\\paradev-${id}`;
}

// existsSync on a named pipe opens a client connection to it; list instead.
export function ipcPathExists(socketPath: string): boolean {
	if (!isWindowsPipePath(socketPath)) return existsSync(socketPath);
	const name = socketPath.replace(WINDOWS_PIPE_PREFIX, "").toLowerCase();
	try {
		return readdirSync("\\\\.\\pipe\\").some(
			(entry) => entry.toLowerCase() === name,
		);
	} catch {
		return false;
	}
}
