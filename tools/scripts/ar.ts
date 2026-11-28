import {
	ARM_RET,
	assertAddr,
	call,
	hex,
	insn,
	jump,
} from "./arm.ts";

/** 書き換え対象。expected を省略すると words[0] と異なるときだけ書き込む。 */
export interface RewriteTarget {
	/** 書き換えるアドレス */
	readonly at: number;
	/** 書き換え前の命令 (ARM アセンブリ文字列) */
	readonly expected?: string;
}

/** フック／上書き後の戻り方。returnWith と resumeAt は併用不可 */
export interface Continuation {
	/** 戻り先で実行する命令 (通常は return 命令の ARM アセンブリ文字列) */
	returnWith?: string;
	/** 戻り先アドレス */
	resumeAt?: number;
}

/** C モジュールの関数をゲームコードにフックする定義 */
export interface HookSpec extends Required<RewriteTarget>, Continuation {
	/** モジュール内の関数シンボル名 */
	symbol: string;
}

/** コンパイル済みの C モジュール */
export interface Module {
	path: string;
	bin: number[];
	symbols: Record<string, number>;
	origin: number;
	/** モジュールをゲームへ適用するフックコード */
	hooks: number[];
}

/** シンボルを取得する。存在しなければ例外を投げる */
export function resolveSymbol(
	symbols: Readonly<Record<string, number>>,
	name: string,
	source: string,
): number {
	if (!Object.hasOwn(symbols, name)) {
		const available = Object.keys(symbols).sort().join(", ");
		throw new Error(
			`Symbol "${name}" not found in ${source}. Available: ${available}`,
		);
	}
	return symbols[name];
}

/** Action Replay コード生成器 */
export class CodeBuilder {
	readonly words: number[] = [];
	private readonly symbols: Readonly<Record<string, number>>;
	private readonly symbolSource: string;
	private openIf = false;

	/**
	 * @param build コード本体
	 * @param mod 含めるモジュール。本体とフックが先頭に追加される
	 */
	constructor(build?: (code: CodeBuilder) => void, mod?: Module) {
		this.symbols = mod?.symbols ?? {};
		this.symbolSource = mod?.path ?? "(no module)";

		if (mod) {
			// 未配置時だけモジュール本体を書き込む
			this.patch({ at: mod.origin }, mod.bin);
			this.append(mod.hooks);
		}

		build?.(this);
	}

	/** モジュールのシンボルを取得する。存在しなければ例外を投げる */
	sym(name: string): number {
		return resolveSymbol(this.symbols, name, this.symbolSource);
	}

	private append(words: readonly number[]): this {
		if (words.length % 2 !== 0) throw new Error("append: odd code word count");
		for (const word of words) this.words.push(word >>> 0);
		return this;
	}

	/** ARコードの2ワードを追加する。prefix はコード種別、addr はアドレス、value は値 */
	private arCode(prefix: number, addr: number, value: number): this {
		return this.append([(prefix << 28) + addr, value]);
	}

	/** 書き込みコード (prefix: 0=32bit, 1=16bit, 2=8bit) */
	private write(prefix: 0 | 1 | 2) {
		return (addr: number, value: number): this => {
			assertAddr(addr, [4, 2, 1][prefix], `${[32, 16, 8][prefix]}bit write address`);
			return this.arCode(prefix, addr, value);
		};
	}

	write32 = this.write(0);
	write16 = this.write(1);
	write8 = this.write(2);

	/**
	 * 条件コードを追加し、endAllIf() まで条件ブロックを開く。
	 * op: 3=LT, 4=GT, 5=EQ, 6=NE。8bit は 16bit 条件の該当バイトに寄せる。
	 */
	private cmp(
		bits: 8 | 16 | 32,
		op: number,
		addr: number,
		value: number,
		mask?: number,
	): this {
		assertAddr(addr, bits / 8, `${bits}bit condition address`);
		if (bits === 32) {
			this.arCode(op, addr, value);
		} else {
			const shift = (addr & 1) * 8;
			const max = 2 ** bits - 1;
			const m = ((mask ?? max) & max) << shift;
			const v = (value & max) << shift;
			this.arCode(op + 4, addr & ~1, (~m << 16) + v);
		}
		this.openIf = true;
		return this;
	}

	/** 8/16bit 比較。mask は比較するビット */
	private cond(bits: 8 | 16, op: number) {
		return (addr: number, value: number, mask?: number): this => this.cmp(bits, op, addr, value, mask);
	}

	/** 32bit 比較 */
	private cond32(op: number) {
		return (addr: number, value: number): this => this.cmp(32, op, addr, value);
	}

	/** ビット判定 (all=false: いずれか、all=true: すべて) */
	private bit(bits: 8 | 16, all: boolean) {
		return (addr: number, mask: number): this => this.cond(bits, all ? 5 : 6)(addr, all ? mask : 0, mask);
	}

	ifLt8 = this.cond(8, 3);
	ifGt8 = this.cond(8, 4);
	ifEq8 = this.cond(8, 5);
	ifNe8 = this.cond(8, 6);
	ifLt16 = this.cond(16, 3);
	ifGt16 = this.cond(16, 4);
	ifEq16 = this.cond(16, 5);
	ifNe16 = this.cond(16, 6);
	ifLt32 = this.cond32(3);
	ifGt32 = this.cond32(4);
	ifEq32 = this.cond32(5);
	ifNe32 = this.cond32(6);

	ifAnyBit8 = this.bit(8, false);
	ifAllBits8 = this.bit(8, true);
	ifAnyBit16 = this.bit(16, false);
	ifAllBits16 = this.bit(16, true);

	/** 開いている条件をすべて閉じる */
	endAllIf(): this {
		if (!this.openIf) {
			throw new Error("endAllIf() called without an open condition");
		}
		this.openIf = false;
		return this.append([0xd2000000, 0]);
	}

	/**
	 * expected と一致したとき words を書き込む。
	 * expected 省略時は words[0] と異なるときだけ書き込む。
	 * 3 ワード以下は write32、それ以上は E コードを使う。
	 */
	patch({ at, expected }: RewriteTarget, words: readonly (number | string)[]): this {
		if (this.openIf) {
			throw new Error("patch: cannot be called inside an open condition (call endAllIf() first)");
		}
		if (words.length === 0) throw new Error("patch: words is empty");
		assertAddr(at, 4, "patch destination");

		const resolvedWords = words.map((word, i) =>
			typeof word === "string" ? insn(word, at + i * 4) : word,
		);
		if (expected === undefined) this.ifNe32(at, resolvedWords[0]);
		else this.ifEq32(at, insn(expected, at));

		if (resolvedWords.length > 3) {
			assertAddr(at + (resolvedWords.length - 1) * 4, 4, "patch end address");
			const padded = resolvedWords.length % 2 === 1 ? [...resolvedWords, 0] : resolvedWords;
			this.arCode(0xe, at, resolvedWords.length * 4).append(padded);
		} else {
			resolvedWords.forEach((word, i) => this.write32(at + i * 4, word));
		}

		return this.endAllIf();
	}

	/**
	 * at の命令を callee への bl に置き換える。
	 * callee を終えると resumeAt へのジャンプか、returnWith の実行。
	 */
	override(
		callee: number,
		{
			at,
			expected,
			resumeAt,
			returnWith,
		}: Required<RewriteTarget> & Continuation,
	): this {
		if (resumeAt !== undefined && returnWith !== undefined) {
			throw new Error(
				"override: resumeAt and returnWith cannot be used together",
			);
		}
		const words: (number | string)[] = [call(at, callee)];
		if (resumeAt !== undefined) words.push(jump(at + 4, resumeAt));
		else if (returnWith !== undefined) words.push(returnWith);
		return this.patch({ at, expected }, words);
	}

	/** 関数先頭の命令を target への b に置き換える。*/
	redirectFunction(target: number, options: Required<RewriteTarget>): this {
		return this.patch(options, [jump(options.at, target)]);
	}

	/** 関数先頭に bx lr を書き込み、即座に return させる。*/
	disableFunction(options: Required<RewriteTarget>): this {
		return this.patch(options, [ARM_RET]);
	}

	/** at の bl oldTarget を bl newTarget に差し替える */
	retargetCall(at: number, oldTarget: number, newTarget: number): this {
		assertAddr(oldTarget, 4, "Call target");
		return this.patch({ at, expected: `bl 0x${hex(oldTarget)}` }, [
			call(at, newTarget),
		]);
	}

	/** at の b oldTarget を b newTarget に差し替える */
	retargetJump(at: number, oldTarget: number, newTarget: number): this {
		assertAddr(oldTarget, 4, "Jump target");
		return this.patch({ at, expected: `b 0x${hex(oldTarget)}` }, [
			jump(at, newTarget),
		]);
	}

	assert(): number[] {
		if (this.openIf) throw new Error(`Unclosed condition: call endAllIf()`);
		if (this.words.length % 2 !== 0) throw new Error("Odd code word count");
		if (this.words.length === 0) throw new Error("Words is empty");
		return this.words;
	}

	toString(sep1: string = " ", sep2: string = "\r\n", last?: string): string {
		const words = this.assert();
		return words.map((word, index) => `${hex(word)}${index !== words.length - 1 ? (index % 2 === 0 ? sep1 : sep2) : (last ?? sep2)}`).join("");
	}
}
