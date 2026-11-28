import fs from "node:fs";
import path from "node:path";

import { Game } from "./formats/cheat.ts";

export interface OutputOptions {
	/** プロジェクトのルートディレクトリ */
	rootDir: string;
	/** usrcheat.dat のデータベース名 */
	databaseName: string;
	/** 出力するゲーム一覧 */
	games: readonly Game[];
}

/**
 * 既存ファイルと内容が異なる場合だけ backup フォルダへ退避してから書き込む。
 * 戻り値は書き込んだかどうか。
 */
function writeOutputFile(filePath: string, data: string | Buffer): boolean {
	const next = typeof data === "string" ? Buffer.from(data) : data;

	if (fs.existsSync(filePath)) {
		const existing = fs.readFileSync(filePath);
		if (existing.equals(next)) return false;

		const backupPath = path.join(
			path.dirname(filePath),
			"backup",
			path.basename(filePath),
		);
		fs.mkdirSync(path.dirname(backupPath), { recursive: true });
		fs.copyFileSync(filePath, backupPath);
	}

	fs.writeFileSync(filePath, next);
	return true;
}

/** チート一式を dist に出力する */
export function writeOutputs(options: OutputOptions): void {
	const { rootDir, databaseName, games } = options;
	const distDir = path.resolve(rootDir, "dist");

	// 全出力を先にメモリ上で構築・検証してから書き込む (途中失敗による不整合を防止)
	const planned: { filePath: string; data: string | Buffer }[] = [];
	const seen = new Set<string>();
	const stage = (fileName: string, data: string | Buffer) => {
		const filePath = path.resolve(distDir, fileName);
		if (path.dirname(filePath) !== distDir) {
			throw new Error(`Output file must reside directly in dist/: "${fileName}"`);
		}
		const key = process.platform === "win32" ? filePath.toLowerCase() : filePath;
		if (seen.has(key)) {
			throw new Error(`Duplicate output file path: "${fileName}"`);
		}
		seen.add(key);
		planned.push({ filePath, data });
	};

	for (const game of games) {
		stage(`${game.id}.txt`, game.toString());
		stage(game.dctFileName, game.toDct());
	}
	stage("usrcheat.dat", Game.toUsrCheat(databaseName, games));

	fs.mkdirSync(distDir, { recursive: true });

	let updated = false;
	for (const { filePath, data } of planned) {
		updated = writeOutputFile(filePath, data) || updated;
	}

	console.log(updated ? "dist: updated" : "dist: up to date");
}
