import type { Cheat, Game } from "./cheat.ts";

const HEADER_SIZE = 0x100;
const DATABASE_NAME_OFFSET = 0x10;
const MAX_DATABASE_NAME_BYTES = 0x4c - DATABASE_NAME_OFFSET - 1; // NUL終端分を確保
const GAME_POINTER_SIZE = 0x10;
const GAME_ENABLED_FLAG = 0xf000;
const CHEAT_ENABLED_FLAG = 0x01000000;
const MAX_CHEAT_CHUNKS = 0x00ffffff;

function padTo4(buffer: Buffer): Buffer {
	const remainder = buffer.length % 4;
	return remainder === 0 ? buffer : Buffer.concat([buffer, Buffer.alloc(4 - remainder)]);
}

function serializeCheat(cheat: Cheat): Buffer[] {
	// name 終端 + 空の comment 終端
	const nameAndComment = padTo4(Buffer.from(`${cheat.name}\0\0`, "utf8"));
	const words = cheat.code.assert();

	// アイテム全体の 4byte チャンク数 (ヘッダ 1 + 名前/コメント + コード)
	const chunks = nameAndComment.length / 4 + 1 + words.length;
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

	return [itemHeader, nameAndComment, codeBlock];
}

/** 1ゲーム分のチートデータブロックを生成する */
function serializeGame(game: Game): Buffer {
	if (game.cheats.length > 0xffff) {
		throw new Error(
			`Game "${game.id}" exceeds usrcheat.dat cheat count limit (${game.cheats.length} > 65535)`,
		);
	}

	const gameHeader = Buffer.alloc(4);
	gameHeader.writeUInt16LE(game.cheats.length, 0);
	gameHeader.writeUInt16LE(GAME_ENABLED_FLAG, 2);

	const masterCode = Buffer.alloc(32);
	masterCode.writeUInt32LE(1, 4); // 既定値: 00000000 00000001 ...

	return Buffer.concat([
		padTo4(Buffer.from(`${game.name}\n\0`, "utf8")),
		gameHeader,
		masterCode,
		...game.cheats.flatMap(serializeCheat),
	]);
}

/** 複数ゲームを含む R4 形式の usrcheat.dat を生成する */
export function serializeUsrCheat(
	databaseName: string,
	games: readonly Game[],
): Buffer {
	const dbNameBytes = Buffer.from(databaseName, "utf8");
	if (dbNameBytes.length > MAX_DATABASE_NAME_BYTES) {
		throw new Error(
			`usrcheat.dat databaseName exceeds ${MAX_DATABASE_NAME_BYTES} UTF-8 bytes (${dbNameBytes.length} bytes)`,
		);
	}

	const header = Buffer.alloc(HEADER_SIZE);
	header.write("R4 CheatCode", 0, "ascii");
	header.writeUInt32LE(HEADER_SIZE, 0x0c);
	dbNameBytes.copy(header, DATABASE_NAME_OFFSET);
	header.write("UsAY", 0x4c, "ascii"); // UTF-8
	header[0x50] = 1; // チート有効

	// ゲームポインタの直後に 16byte の終端ブロックを置く
	const firstGameOffset = HEADER_SIZE + (games.length + 1) * GAME_POINTER_SIZE;

	const bodies = games.map(serializeGame);
	const pointers: Buffer[] = [];
	let offset = firstGameOffset;
	for (let i = 0; i < games.length; i++) {
		const game = games[i];
		const body = bodies[i];

		if (!/^[\x20-\x7e]{4}$/.test(game.id)) {
			throw new Error(`usrcheat.dat game.id must be 4 printable ASCII characters: "${game.id}"`);
		}
		if (!Number.isInteger(game.crc) || game.crc < 0 || game.crc > 0xffffffff) {
			throw new Error(`usrcheat.dat game.crc must be a uint32: ${game.crc}`);
		}

		const pointer = Buffer.alloc(GAME_POINTER_SIZE);
		pointer.write(game.id, 0, "ascii");
		pointer.writeUInt32LE(game.crc, 4);
		pointer.writeUInt32LE(offset, 8);
		pointers.push(pointer);

		offset += body.length;
	}

	return Buffer.concat([
		header,
		...pointers,
		Buffer.alloc(GAME_POINTER_SIZE),
		...bodies,
	]);
}
