# Development Reference

ニンテンドーDS（ARM946E-S / ARMv5TE）向けベアメタル C コードをコンパイルし、Action Replay チート一式を生成・DeSmuME 上で実行するリポジトリ。

## 全体構成

- **ビルド**: TypeScript（`build.ts` + `tools/scripts/`）が `make module` 経由で `src/*.c` をコンパイルし、`dist/` に `<GAME_ID>.txt`・`.dct`・`usrcheat.dat` を出力する。
- **DeSmuME 実行**: `exec.lua` がプロジェクトルートで `make` を実行し、`emu.gamecode()` に対応する `dist/<GAME_ID>.txt` から `runtime_cheat_names` で指定したチートだけを毎フレーム `tools/desmume/ar.lua` で適用する。
- **ツールチェーン前提**: `arm-none-eabi-*`, Node.js 24+, GNU `make`（+ POSIX シェル）, Lua 5.1 対応 DeSmuME。

## コマンド

- `make`（`npm run build`）: `.ts` / `tsconfig.json` 変更時のみ型チェック（`build/.typecheck`）→ `build.ts` 実行 → `dist/` 出力。既存ファイルと差分がある場合のみ `dist/backup/` へ退避してから上書きし、`dist: up to date` / `dist: updated` を 1 行出力する。
- `make typecheck`（`npm run typecheck`）: `tsc --noEmit` のみ実行。
- `make diff`: `dist/backup/*.txt` と `dist/*.txt` の差分表示。
- `make clean`: `build/` を削除。

## ファイルマップ

| パス | 役割 |
| --- | --- |
| `build.ts` | RAM 配置（`RamAllocator`）、モジュール・フック・チート定義、`Game` メタ情報。 |
| `makefile` | `SRC_DIR := src`, `-Isrc`, `-MMD -MP` 依存追跡。`arm.ts` から `make module SRC=<src/相対パス> ADDR=... BSS=...` で呼ばれる。 |
| `linker.ld` | `.text` / `.rodata` / `.data` / `.bss (NOLOAD)` 配置と、ゲーム内既存関数の `PROVIDE(name = 0x...);`。 |
| `compile_flags.txt` | `clangd` 用設定（`makefile` のフラグ + `-Wno-uninitialized`）。 |
| `src/*.c`, `symbols.h` | ベアメタル C モジュールとゲーム内アドレス・定数定義。 |
| `tools/scripts/arm.ts` | `insn(text, at?)`（`as`→`ld`→`objcopy` で 4B 機械語生成）、`isPcRelativeArmInsn`、`jump`/`call`、`compile`。 |
| `tools/scripts/ar.ts` | `CodeBuilder`（AR コード生成・シンボル解決）。 |
| `tools/scripts/ram.ts` | `RamAllocator`（コード/BSS カーソル管理・領域衝突検出・フック用トランポリン生成）。 |
| `tools/scripts/formats/`, `output.ts` | `.txt` / `.dct` / `usrcheat.dat` 生成と、全出力をメモリ上で検証してからの書き出し・バックアップ。 |
| `exec.lua`, `tools/desmume/` | DeSmuME 用ランナーと AR 実行器（`ar.lua`, 補完用の `desmume_api.lua`）。 |
| `dump_to_json.ts` | `Log Dump` で `.dsv` にダンプした乱数ログを JSON 変換するツール。 |

## 規約と注意点

### ベアメタル C（`src/`）
- `-mcpu=arm946e-s -march=armv5te -marm -Os -ffreestanding -nostdlib` でビルド。
- libc およびハードウェア除算命令がないため、`/` `%` を使うと `__aeabi_uidiv` 等の未定義シンボルエラーになる。
- 初期値付き大域変数は `.data` に入り AR コード行数を増やすため、大きなバッファは初期化子なしで `.bss` に置く。
- `.bss` をゼロクリアするスタートアップコードはない（起動時に該当 RAM 領域が 0 である前提）。
- ゲーム既存関数を呼ぶには `linker.ld` に `PROVIDE(sym = 0x...);` を追加し C 側で `extern` 宣言する。そのモジュールが参照している `PROVIDE` シンボルは `build.ts` 側からも `mod.sym("sym")` で取得できる。

### フック・トランポリン（`ram.ts`）
- 自動生成されるトランポリンは `stmdb sp!, {r0-r12, lr}` → `bl func` → `ldmia sp!, {r0-r12, lr}`。
  - **第1引数に退避レジスタ配列は渡されない**。フック地点の元の `r0`〜`r3` はそのまま残るため、通常引数または `register ... asm("r0")` で参照する。
  - 退避レジスタへ直接アクセスする場合は `register uint32_t* sp asm("sp");` 経由で `sp[0]`〜`sp[12]`（`r0`〜`r12`）、`sp[13]`（`lr`）を参照する（C 関数のプロローグによる `sp` 移動に注意）。
  - **`CPSR`（N/Z/C/V フラグ）は退避・復元しない**ため、比較命令と条件分岐・条件実行の間などフラグが生存している位置にはフックしない。
- `returnWith` / `resumeAt` 省略時は `expected` をトランポリン末尾に複製して `at + 4` へ戻るため、PC 相対命令（`b` / `bl` / `adr` / `pc` 参照）はビルド時にエラーになる。

### 命令指定・AR コード生成（`ar.ts` / `arm.ts`）
- `expected`・`returnWith` は ARM アセンブリ文字列専用（例: `"cmp r0, #7"`, `"b 0x020b5824"`）。`b` / `bl` 等は `at`（またはトランポリン配置アドレス）を使ってリンク解決される。同じ命令でも複数エンコーディングがあり得るため、ゲーム実バイトと一致させること。
- nds-bootstrap / NitroHax では `D0` が全 `if` を閉じる挙動になるため、条件ブロックは `if*` を積んで `endAllIf()`（`D2`）で一括終了する。開いている条件内で `patch` 系メソッドを呼ぶとエラーになる。
- モジュール本体は `mod.origin` 先頭 4 バイトが異なるときだけ展開される（実行中に書き換わる `.data` を毎フレーム上書きしないため）。DeSmuME で修正を再適用する際は、チート未適用状態のステートをロードする。
