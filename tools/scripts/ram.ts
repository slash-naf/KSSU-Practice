import {
	ARM_POP,
	ARM_PUSH,
	assertAddr,
	call,
	compile,
	hex,
	insn,
	isPcRelativeArmInsn,
	jump,
} from "./arm.ts";
import {
	CodeBuilder,
	type HookSpec,
	type Module,
	resolveSymbol,
} from "./ar.ts";

/** コード／BSS の配置を管理する */
export class RamAllocator {
	codeCursor: number;
	bssCursor: number;
	readonly bssOrigin: number;
	readonly endAddr: number;
	private readonly rootDir: string;

	constructor(
		rootDir: string,
		codeAddr: number,
		bssAddr: number,
		endAddr: number,
	) {
		assertAddr(codeAddr, 4, "Code start address");
		assertAddr(bssAddr, 4, "BSS start address");
		assertAddr(endAddr, 4, "Memory end address");
		if (codeAddr > bssAddr || bssAddr > endAddr) {
			throw new Error(
				`Invalid RAM layout: codeAddr (0x${hex(codeAddr)}) <= bssAddr (0x${hex(bssAddr)}) <= endAddr (0x${hex(endAddr)}) required`,
			);
		}
		this.rootDir = rootDir;
		this.codeCursor = codeAddr;
		this.bssCursor = bssAddr;
		this.bssOrigin = bssAddr;
		this.endAddr = endAddr;
	}

	private allocate(size: number, context: string): void {
		this.codeCursor += size;
		if (this.codeCursor > this.bssOrigin) {
			throw new Error(
				`Code allocation for '${context}' overlaps BSS region.\n` +
					`Code limit: 0x${hex(this.codeCursor)} (size: 0x${hex(size)})\n` +
					`BSS start:  0x${hex(this.bssOrigin)}`,
			);
		}
	}

	createModule(filePath: string, hooks: readonly HookSpec[] = []): Module {
		const origin = this.codeCursor;
		const lib = compile(this.rootDir, filePath, origin, this.bssCursor);

		this.allocate(lib.bin.length * 4, `${filePath} (Main Body)`);

		const bssEnd = resolveSymbol(lib.symbols, "__bss_end", filePath);
		if (bssEnd < this.bssCursor) {
			throw new Error(
				`BSS end address for '${filePath}' (0x${hex(bssEnd)}) precedes current BSS cursor (0x${hex(this.bssCursor)})`,
			);
		}
		this.bssCursor = bssEnd;
		if (this.bssCursor > this.endAddr) {
			throw new Error(
				`BSS allocation for '${filePath}' exceeds memory limit.\n` +
					`BSS limit:  0x${hex(this.bssCursor)}\n` +
					`Memory End: 0x${hex(this.endAddr)}`,
			);
		}

		const mod: Module = {
			path: filePath,
			bin: lib.bin,
			symbols: lib.symbols,
			origin,
			hooks: [],
		};

		for (const spec of hooks) {
			this.addHook(mod, spec);
		}

		return mod;
	}

	private addHook(mod: Module, spec: HookSpec): void {
		if (spec.returnWith !== undefined && spec.resumeAt !== undefined) {
			throw new Error(
				`Hook "${spec.symbol}": returnWith and resumeAt cannot be used together`,
			);
		}
		assertAddr(spec.at, 4, `Hook "${spec.symbol}" address`);

		const target = resolveSymbol(mod.symbols, spec.symbol, mod.path);
		const trampolineAddr = this.codeCursor;

		// トランポリン: レジスタ退避 -> C 関数呼び出し -> 復帰
		const trampoline = [
			ARM_PUSH,
			call(trampolineAddr + 4, target),
			ARM_POP,
		];
		const nextAddr = () => trampolineAddr + trampoline.length * 4;

		if (spec.returnWith !== undefined) {
			trampoline.push(insn(spec.returnWith, nextAddr()));
		} else if (spec.resumeAt !== undefined) {
			trampoline.push(jump(nextAddr(), spec.resumeAt));
		} else {
			if (isPcRelativeArmInsn(spec.expected)) {
				throw new Error(
					`Hook "${spec.symbol}" at 0x${hex(spec.at)}: expected instruction ("${spec.expected}") is PC-relative and cannot be relocated to trampoline; specify resumeAt or returnWith`,
				);
			}
			trampoline.push(insn(spec.expected, spec.at));
			trampoline.push(jump(nextAddr(), spec.at + 4));
		}

		mod.bin.push(...trampoline);

		const hook = new CodeBuilder((code) =>
			code.patch({ at: spec.at, expected: spec.expected }, [
				jump(spec.at, trampolineAddr),
			]),
		);
		mod.hooks.push(...hook.words);

		this.allocate(
			trampoline.length * 4,
			`${mod.path}::${spec.symbol} (Hook Trampoline)`,
		);
	}
}
