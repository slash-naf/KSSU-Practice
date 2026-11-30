import fs from "node:fs";

interface LogEntry {
	/** 呼び出し元アドレスまたはQL情報 */
	w1: number;
	/** 乱数更新タイマー (w2の上位16bit) */
	seedTimer: number;
	/** 乱数値 (w2の下位16bit) */
	seed: number;
}

// 入出力パスの設定 (第1引数: 入力 .dsv, 第2引数: 出力 .json 省略時は <入力>_log.json)
const [, , input, outputArg] = process.argv;
if (!input) {
	console.error("Usage: node dump_to_json.ts <input.dsv> [output.json]");
	process.exit(1);
}
const output = outputArg ?? `${input.replace(/\.[^.]+$/, "")}_log.json`;

const buf = fs.readFileSync(input);
const wordCount = buf.readUInt32LE(0);
const entryCount = Math.min(Math.floor(wordCount / 2), Math.floor((buf.length - 4) / 8));

// ログエントリのパース (各エントリ 8 バイト: w1 = caller/gameState, w2 = timer & seed)
const entries: LogEntry[] = [];
for (let i = 0; i < entryCount; i++) {
	const w1 = buf.readUInt32LE(4 + i * 8);
	const w2 = buf.readUInt32LE(8 + i * 8);

	entries.push({
		w1,
		seedTimer: (w2 >>> 16) & 0xffff,
		seed: w2 & 0xffff,
	});
}

fs.writeFileSync(output, JSON.stringify(entries));
console.log(`Saved ${entries.length} entries to ${output}`);
