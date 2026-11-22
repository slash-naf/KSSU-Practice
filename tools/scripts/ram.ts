import {
	ARM_POP,
	ARM_PUSH,
	assertAligned,
	call,
	compile,
	hex,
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

		const bssEnd = lib.symbols["__bss_end"];
		if (bssEnd !== undefined) {
			this.bssCursor = bssEnd;
			if (this.bssCursor > this.endAddr) {
				throw new Error(
					`BSS allocation for '${filePath}' exceeds memory limit.\n` +
						`BSS limit:  0x${hex(this.bssCursor)}\n` +
						`Memory End: 0x${hex(this.endAddr)}`,
				);
			}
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
		assertAligned(spec.at, 4, `Hook "${spec.symbol}" address`);

		const target = resolveSymbol(mod.symbols, spec.symbol, mod.path);
		const expected = spec.expected;
		const trampolineAddr = this.codeCursor;

		// トランポリン: レジスタ退避 -> C 関数呼び出し -> 復帰
		const trampoline = [
			ARM_PUSH,
			call(trampolineAddr + 4, target),
			ARM_POP,
		];

		if (spec.returnWith !== undefined) {
			trampoline.push(spec.returnWith);
		} else if (spec.resumeAt !== undefined) {
			trampoline.push(
				jump(trampolineAddr + trampoline.length * 4, spec.resumeAt),
			);
		} else {
			trampoline.push(expected);
			trampoline.push(
				jump(trampolineAddr + trampoline.length * 4, spec.at + 4),
			);
		}

		mod.bin.push(...trampoline);

		const hook = new CodeBuilder();
		hook.patch({ at: spec.at, expected }, [
			jump(spec.at, trampolineAddr),
		]);
		mod.hooks.push(...hook.words);

		this.allocate(
			trampoline.length * 4,
			`${mod.path}::${spec.symbol} (Hook Trampoline)`,
		);
	}
}
