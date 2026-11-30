import type { CodeBuilder } from "./ar.ts";
import { serializeUsrCheat } from "./usrcheat.ts";

/** ビルド時に組み立てるチート定義 */
export interface Cheat {
	/** チート名 */
	name: string;
	/** コメント (usrcheat.dat 用・省略可) */
	comment?: string;
	/** 初期状態で有効にするか */
	enabled: boolean;
	/** Action Replay コード */
	code: CodeBuilder;
}

export interface GameOptions {
	/** ゲームID (4文字) */
	id: string;
	/** ゲームコードのCRC32 */
	crc: number;
	/** ゲーム名 */
	name: string;
	/** シリアル (例: NTR-YKWJ-JPN) */
	serial: string;
	/** DeSmuME用チートファイル名 (.dct) */
	dctFileName: string;
	/** チート一覧 */
	cheats: readonly Cheat[];
}

/** 1ゲーム分のメタ情報とチート一覧 */
export class Game {
	readonly id: string;
	readonly crc: number;
	readonly name: string;
	readonly serial: string;
	readonly dctFileName: string;
	readonly cheats: readonly Cheat[];

	constructor(options: GameOptions) {
		for (const [label, value] of [
			["game.name", options.name],
			["game.serial", options.serial],
		] as const) {
			if (!value || /[\r\n\0]/.test(value)) {
				throw new Error(`${label} must be a non-empty single-line string: "${value}"`);
			}
		}
		for (const [label, value] of [
			["game.id", options.id],
			["game.dctFileName", options.dctFileName],
		] as const) {
			if (!value || /[\r\n\0/\\]/.test(value) || value === "." || value === "..") {
				throw new Error(`${label} must be a plain file name component: "${value}"`);
			}
		}

		const seenCheatNames = new Set<string>();
		for (const cheat of options.cheats) {
			if (!cheat.name || /[\r\n\0\]]/.test(cheat.name)) {
				throw new Error(`Invalid cheat name "${cheat.name}" in game "${options.id}" (cannot be empty or contain ']', NUL, or newlines)`);
			}
			if (cheat.comment?.includes("\0")) {
				throw new Error(`Invalid cheat comment for "${cheat.name}" in game "${options.id}" (cannot contain NUL)`);
			}
			if (seenCheatNames.has(cheat.name)) {
				throw new Error(`Duplicate cheat name "${cheat.name}" in game "${options.id}"`);
			}
			seenCheatNames.add(cheat.name);
		}

		this.id = options.id;
		this.crc = options.crc;
		this.name = options.name;
		this.serial = options.serial;
		this.dctFileName = options.dctFileName;
		this.cheats = options.cheats;
	}

	/** Action Replay コード (`<ゲームID>.txt`) を生成する */
	toString(): string {
		return this.cheats.map((cheat) => `[${cheat.name}]\r\n${cheat.code.toString()}`).join("");
	}

	/** DeSmuME 用チートファイル (`.dct`) を生成する */
	toDct(): string {
		return [
			"; DeSmuME cheats file. VERSION 2.000",
			`Name=${this.name}`,
			`Serial=${this.serial}`,
			"",
			"; cheats list",
			...this.cheats.map((cheat) => `AR ${cheat.enabled ? 1 : 0} ${cheat.code.toString("", ",", " ;")}${cheat.name}`),
		].join("\r\n") + "\r\n\r\n";
	}

	/** 複数ゲームを含む R4 形式のチートデータベース (`usrcheat.dat`) を生成する */
	static toUsrCheat(databaseName: string, games: readonly Game[]): Buffer {
		return serializeUsrCheat(databaseName, games);
	}
}
