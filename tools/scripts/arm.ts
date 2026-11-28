import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// ARM 命令
export const ARM_PUSH = 0xE92D5FFF; // stmdb r13!,{r0-r12,r14}
export const ARM_POP = 0xE8BD5FFF; // ldmia r13!,{r0-r12,r14}
export const ARM_RET = 0xE12FFF1E; // bx r14

/** 16進数表記にする */
export const hex = (value: number, width = 8): string => (value >>> 0).toString(16).toUpperCase().padStart(width, "0");

export function assertAddr(addr: number, alignment: number, label = "Address") {
	if (addr % alignment !== 0 || addr < 0x00000000 || 0x0FFFFFFF < addr) {
		throw new Error(`${label} must be ${alignment}-byte aligned in 0x00000000..0x0FFFFFFF: 0x${hex(addr)}`);
	}
}

const asmCache = new Map<string, number>();

const ARM_COND = "(?:eq|ne|cs|hs|cc|lo|mi|pl|vs|vc|hi|ls|ge|lt|gt|le|al)?";
const BRANCH_RE = new RegExp(`^bl?${ARM_COND}$`, "i");
const ADR_RE = new RegExp(`^adrl?${ARM_COND}$`, "i");
const REG_OPERAND_RE = /^(?:r\d+|sp|lr|sl|fp|ip|pc)$/i;

function classifyAsm(text: string): { isBranch: boolean; isPcRel: boolean } {
	const stripped = text
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(?:@|;|\/\/).*$/, "")
		.trim();
	const [, mnemonic = "", operands = ""] = stripped.match(/^(\S+)(?:\s+(.*))?$/) ?? [];
	const isBranch =
		BRANCH_RE.test(mnemonic) ||
		(mnemonic.toLowerCase() === "blx" && !REG_OPERAND_RE.test(operands));
	const isPcRel = isBranch || ADR_RE.test(mnemonic) || /\b(?:pc|r15)\b/i.test(operands);
	return { isBranch, isPcRel };
}

/**
 * トランポリンへそのまま複製して後続へフォールスルーできない命令かを
 * アセンブリ文字列から判定する (PC 相対分岐・adr・pc/r15 参照を検出)。
 */
export function isPcRelativeArmInsn(text: string): boolean {
	return classifyAsm(text).isPcRel;
}

/** 1命令を ARM アセンブラで組み立てる。b/bl 等の配置依存命令は at を指定する */
export function insn(text: string, at?: number): number {
	const { isBranch, isPcRel } = classifyAsm(text);
	if (at !== undefined) {
		assertAddr(at, 4, "Instruction address");
	} else if (isBranch) {
		throw new Error(`insn: branch "${text}" requires an address (at)`);
	}

	const cacheKey = at !== undefined && isPcRel ? `${hex(at)}:${text}` : text;
	const cached = asmCache.get(cacheKey);
	if (cached !== undefined) return cached;

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kssu-insn-"));
	let data: Buffer;
	try {
		const objPath = path.join(dir, "insn.o");
		const elfPath = path.join(dir, "insn.elf");
		const binPath = path.join(dir, "insn.bin");
		try {
			execFileSync(
				"arm-none-eabi-as",
				["-mcpu=arm946e-s", "-march=armv5te", "-o", objPath, "-"],
				{
					input: `.arm\n.syntax unified\n.text\n${text}\n`,
					encoding: "utf8",
					stdio: "pipe",
				},
			);
			execFileSync(
				"arm-none-eabi-ld",
				[`-Ttext=0x${hex(at ?? 0)}`, "-e", "0", "-o", elfPath, objPath],
				{ encoding: "utf8", stdio: "pipe" },
			);
			execFileSync(
				"arm-none-eabi-objcopy",
				["-O", "binary", "-S", elfPath, binPath],
				{ encoding: "utf8", stdio: "pipe" },
			);
		} catch (error) {
			const detail = (error as { stderr?: string }).stderr?.trim();
			throw new Error(`insn: failed to assemble "${text}"${detail ? `: ${detail}` : ""}`);
		}
		data = fs.readFileSync(binPath);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}

	if (data.length !== 4) {
		throw new Error(`insn: expected exactly one 4-byte ARM instruction: "${text}" (got ${data.length} bytes)`);
	}

	const word = data.readUInt32LE(0);
	asmCache.set(cacheKey, word);
	return word;
}

/** 分岐命令 (b / bl) を組み立てる */
const branch = (opcode: number) => (from: number, to: number): number => {
	assertAddr(from, 4);
	assertAddr(to, 4);
	const offset = (to - from) / 4 - 2;
	if (offset < -0x800000 || offset > 0x7fffff) {
		throw new Error(
			`Branch target out of range (±32MB): 0x${hex(from)} -> 0x${hex(to)}`,
		);
	}
	return (opcode + (offset & 0x00ffffff)) >>> 0;
};
export const jump = branch(0xea000000); // b
export const call = branch(0xeb000000); // bl

interface BuildLibrary {
	bin: number[];
	symbols: Record<string, number>;
}

/**
 * make を実行して C ソースをコンパイルし、フラットバイナリとシンボルを読み込む。
 */
export function compile(
	rootDir: string,
	filePath: string,
	origin: number,
	bss: number,
): BuildLibrary {
	const normalizedPath = filePath.replace(/\\/g, "/");
	const name = normalizedPath.replace(/\.[^.]+$/, "").replace(/\//g, "__");
	const args = [
		"--no-print-directory",
		"module",
		`SRC=source/${normalizedPath}`,
		`ADDR=0x${hex(origin)}`,
		`BSS=0x${hex(bss)}`,
	];

	try {
		execFileSync("make", args, { cwd: rootDir, stdio: "pipe" });
	} catch (error) {
		// 失敗時だけコンパイラの出力を見せる
		const { stdout, stderr } = error as { stdout?: Buffer; stderr?: Buffer };
		const output = `${stdout ?? ""}${stderr ?? ""}`.trim();
		if (output) console.error(output);
		throw error;
	}

	const binPath = path.join(rootDir, "build", `${name}.bin`);
	const symPath = path.join(rootDir, "build", `${name}.txt`);

	const data = fs.readFileSync(binPath);
	if (data.length % 4 !== 0) {
		throw new Error(`Compiled binary "${binPath}" is not 4-byte aligned (${data.length} bytes)`);
	}
	const bin: number[] = [];
	for (let i = 0; i < data.length; i += 4) bin.push(data.readUInt32LE(i));

	const symbols = Object.create(null) as Record<string, number>;
	const symbolText = fs.readFileSync(symPath, "utf8");
	for (const line of symbolText.split(/\r?\n/)) {
		const match = line.match(/^\s*([0-9a-fA-F]+)\s+\w\s+(\S+)/);
		if (match) symbols[match[2]] = Number.parseInt(match[1], 16);
	}

	return { bin, symbols };
}
