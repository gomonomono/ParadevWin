import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

type Env = Record<string, string | undefined>;

function envValue(env: Env, name: string): string | undefined {
	if (env[name] !== undefined) return env[name];
	const key = Object.keys(env).find(
		(candidate) => candidate.toUpperCase() === name.toUpperCase(),
	);
	return key ? env[key] : undefined;
}

function findPwsh(env: Env): string | null {
	for (const dir of (envValue(env, "PATH") ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, "pwsh.exe");
		if (existsSync(candidate)) return candidate;
	}
	const programFiles = envValue(env, "ProgramFiles");
	if (programFiles) {
		const candidate = join(programFiles, "PowerShell", "7", "pwsh.exe");
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

// Same order as VS Code: PowerShell 7, then Windows PowerShell, then cmd.
export function resolveWindowsDefaultShell(env: Env = process.env): string {
	const pwsh = findPwsh(env);
	if (pwsh) return pwsh;
	const systemRoot = envValue(env, "SystemRoot") ?? "C:\\Windows";
	const windowsPowerShell = join(
		systemRoot,
		"System32",
		"WindowsPowerShell",
		"v1.0",
		"powershell.exe",
	);
	if (existsSync(windowsPowerShell)) return windowsPowerShell;
	return envValue(env, "ComSpec") || "cmd.exe";
}

export function isPowerShell(shell: string): boolean {
	const name = shell.split(/[\\/]/).pop()?.toLowerCase() ?? "";
	return /^(pwsh|powershell)(\.exe)?$/.test(name);
}
