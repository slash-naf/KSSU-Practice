import fs from "node:fs";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";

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

declare const instructionBrand: unique symbol;

/** アセンブル済みの ARM 命令コード */
export type Instruction = number & { readonly [instructionBrand]: true };

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

const asmCache = new Map<string, number>();

/** 1命令を ARM アセンブラで組み立てる */
export function insn(text: string): Instruction {
	const cached = asmCache.get(text);
	if (cached !== undefined) return cached as Instruction;

	let listing: string;
	try {
		listing = execFileSync(
			"arm-none-eabi-as",
			["-mcpu=arm946e-s", "-march=armv5te", "-al", "-o", NULL_DEVICE, "-"],
			{
				input: `.arm\n.syntax unified\n.text\n${text}\n`,
				encoding: "utf8",
				stdio: "pipe",
			},
		);
	} catch (error) {
		const detail = (error as { stderr?: string }).stderr?.trim();
		throw new Error(
			`insn: failed to assemble "${text}"${detail ? `: ${detail}` : ""}`,
		);
	}

	// リスティングのデータ列 (タブより前の末尾8桁) をバイト列として取り出す
	const words = listing.split(/\r?\n/).flatMap((line) => {
		const match = /([0-9a-f]{8})\s*$/i.exec(line.split("\t")[0]);
		return match ? [match[1]] : [];
	});
	if (words.length !== 1) {
		throw new Error(`insn: expected exactly one instruction: "${text}"`);
	}

	const word = parseInt(words[0].match(/../g)!.reverse().join(""), 16);
	asmCache.set(text, word);
	return word as Instruction;
}

/** 分岐命令 (b / bl) を組み立てる */
const branch = (opcode: number) => (from: number, to: number): Instruction => {
	assertAddr(from, 4);
	assertAddr(to, 4);
	return opcode + (((to - from) / 4 - 2) & 0x00ffffff) as Instruction;
};
export const jump = branch(0xea000000); // b
export const call = branch(0xeb000000); // bl

interface BuildLibrary {
	bin: number[];
	symbols: Record<string, number>;
}

function moduleName(filePath: string): string {
	return path.basename(filePath).replace(/\.[^.]+$/, "");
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
	const name = moduleName(filePath);
	const cmd = [
		"make",
		"--no-print-directory",
		"module",
		`SRC=source/${filePath}`,
		`ADDR=0x${hex(origin)}`,
		`BSS=0x${hex(bss)}`,
	].join(" ");

	try {
		execSync(cmd, { cwd: rootDir, stdio: "pipe" });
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
	const bin: number[] = [];
	for (let i = 0; i < data.length; i += 4) bin.push(data.readUInt32LE(i));

	const symbols: Record<string, number> = {};
	const symbolText = fs.readFileSync(symPath, "utf8");
	for (const line of symbolText.split(/\r?\n/)) {
		const match = line.match(/^\s*([0-9a-fA-F]+)\s+\w\s+(\S+)/);
		if (match) symbols[match[2]] = Number.parseInt(match[1], 16);
	}

	return { bin, symbols };
}
