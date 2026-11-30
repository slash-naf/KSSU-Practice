import type { Cheat, Game } from "./cheat.ts";

const MAGIC = "R4 CheatCode";
const HEADER_SIZE = 0x100;
const DATABASE_NAME_OFFSET = 0x10;
const ENCODING_OFFSET = 0x4c;
const ENCODING_UTF8 = "UsAY";
const DATABASE_ENABLED_OFFSET = 0x50;
const MAX_DATABASE_NAME_BYTES = ENCODING_OFFSET - DATABASE_NAME_OFFSET - 1; // NUL終端分を確保

const GAME_POINTER_SIZE = 0x10;
const GAME_ENABLED_FLAG = 0xf000;
const CHEAT_ENABLED_FLAG = 0x01000000;
const MAX_CHEAT_COUNT = 0xffff;
const MAX_CHEAT_CHUNKS = 0x00ffffff;
const MAX_UINT32 = 0xffffffff;

// 既定のマスターコード (32byte): 00000000 00000001 00000000 ...
const DEFAULT_MASTER_CODE = Buffer.alloc(32);
DEFAULT_MASTER_CODE.writeUInt32LE(1, 4);

const POINTER_TERMINATOR = Buffer.alloc(GAME_POINTER_SIZE);

function assertNoNul(value: string, label: string): void {
	if (value.includes("\0")) {
		throw new Error(`usrcheat.dat ${label} cannot contain NUL byte: "${value}"`);
	}
}

/** 複数の NUL 終端 UTF-8 文字列を連結し、4byte 境界までゼロパディングする */
function encodeAlignedStrings(entries: readonly [label: string, value: string][]): Buffer {
	for (const [label, value] of entries) {
		assertNoNul(value, label);
	}
	const raw = Buffer.from(entries.map(([, value]) => `${value}\0`).join(""), "utf8");
	const remainder = raw.length % 4;
	return remainder === 0 ? raw : Buffer.concat([raw, Buffer.alloc(4 - remainder)]);
}

/** 256byte のファイルヘッダを生成する */
function serializeHeader(databaseName: string): Buffer {
	assertNoNul(databaseName, "databaseName");
	const dbNameBytes = Buffer.from(databaseName, "utf8");
	if (dbNameBytes.length > MAX_DATABASE_NAME_BYTES) {
		throw new Error(
			`usrcheat.dat databaseName exceeds ${MAX_DATABASE_NAME_BYTES} UTF-8 bytes (${dbNameBytes.length} bytes)`,
		);
	}

	const header = Buffer.alloc(HEADER_SIZE);
	header.write(MAGIC, 0, "ascii");
	header.writeUInt32LE(HEADER_SIZE, 0x0c);
	dbNameBytes.copy(header, DATABASE_NAME_OFFSET);
	header.write(ENCODING_UTF8, ENCODING_OFFSET, "ascii");
	header[DATABASE_ENABLED_OFFSET] = 1; // チート有効
	return header;
}

/** 16byte のゲームポインタエントリを生成する */
function serializeGamePointer(game: Game, offset: number): Buffer {
	if (!/^[\x20-\x7e]{4}$/.test(game.id)) {
		throw new Error(`usrcheat.dat game.id must be 4 printable ASCII characters: "${game.id}"`);
	}
	if (!Number.isInteger(game.crc) || game.crc < 0 || game.crc > MAX_UINT32) {
		throw new Error(`usrcheat.dat game.crc must be a uint32: ${game.crc}`);
	}
	if (!Number.isInteger(offset) || offset < 0 || offset > MAX_UINT32) {
		throw new Error(`usrcheat.dat game "${game.id}" offset exceeds uint32 range: ${offset}`);
	}

	const pointer = Buffer.alloc(GAME_POINTER_SIZE);
	pointer.write(game.id, 0, "ascii");
	pointer.writeUInt32LE(game.crc, 4);
	pointer.writeUInt32LE(offset, 8);
	return pointer;
}

/** 1チート分のデータブロックを生成する */
function serializeCheat(cheat: Cheat): Buffer {
	const textBlock = encodeAlignedStrings([
		["cheat.name", cheat.name],
		["cheat.comment", cheat.comment ?? ""],
	]);
	const words = cheat.code.assert();

	// アイテムヘッダ以降の 4byte チャンク数 (名前/コメント + コード長 1 + コード本体)
	const chunks = textBlock.length / 4 + 1 + words.length;
	if (chunks > MAX_CHEAT_CHUNKS) {
		throw new Error(
			`Cheat "${cheat.name}" exceeds usrcheat.dat 24-bit chunk limit (${chunks} > ${MAX_CHEAT_CHUNKS})`,
		);
	}

	const itemHeader = Buffer.alloc(4);
	itemHeader.writeUInt32LE(((cheat.enabled ? CHEAT_ENABLED_FLAG : 0) | chunks) >>> 0, 0);

	const codeBlock = Buffer.alloc((1 + words.length) * 4);
	codeBlock.writeUInt32LE(words.length, 0);
	for (let i = 0; i < words.length; i++) {
		codeBlock.writeUInt32LE(words[i], (i + 1) * 4);
	}

	return Buffer.concat([itemHeader, textBlock, codeBlock]);
}

/** 1ゲーム分のチートデータブロックを生成する */
function serializeGame(game: Game): Buffer {
	if (game.cheats.length > MAX_CHEAT_COUNT) {
		throw new Error(
			`Game "${game.id}" exceeds usrcheat.dat cheat count limit (${game.cheats.length} > ${MAX_CHEAT_COUNT})`,
		);
	}

	const gameHeader = Buffer.alloc(4);
	gameHeader.writeUInt16LE(game.cheats.length, 0);
	gameHeader.writeUInt16LE(GAME_ENABLED_FLAG, 2);

	return Buffer.concat([
		encodeAlignedStrings([["game.name", game.name]]),
		gameHeader,
		DEFAULT_MASTER_CODE,
		...game.cheats.map(serializeCheat),
	]);
}

/** 複数ゲームを含む R4 形式の usrcheat.dat を生成する */
export function serializeUsrCheat(
	databaseName: string,
	games: readonly Game[],
): Buffer {
	const header = serializeHeader(databaseName);
	const bodies = games.map(serializeGame);

	// ゲームポインタテーブルの直後に 16byte の終端ブロックを置く
	let offset = HEADER_SIZE + (games.length + 1) * GAME_POINTER_SIZE;
	const pointers = games.map((game, i) => {
		const pointer = serializeGamePointer(game, offset);
		offset += bodies[i].length;
		return pointer;
	});

	return Buffer.concat([header, ...pointers, POINTER_TERMINATOR, ...bodies]);
}
