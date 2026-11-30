--- ActionReplay コードの読み込みと実行
-- ビルド・コード生成は TypeScript (build.ts / tools/scripts) が行い、
-- Lua 側は生成されたコードを読み込んで DeSmuME 上で実行するだけにしている。

local M = {}

local function read_codes(path)
	local cheats = {}
	local current = nil
	local file, err = io.open(path, "r")
	if not file then
		error("Cannot open Action Replay file: " .. tostring(path) .. " (" .. tostring(err) .. ")")
	end

	for line in file:lines() do
		local name = line:match("^%[([^%]]+)%]%s*$")
		if name then
			current = { name = name, codes = {} }
			table.insert(cheats, current)
		elseif current then
			local a, b = line:match("^%s*(%x%x%x%x%x%x%x%x)%s+(%x%x%x%x%x%x%x%x)")
			if a and b then
				table.insert(current.codes, tonumber(a, 16))
				table.insert(current.codes, tonumber(b, 16))
			end
		end
	end

	file:close()
	return cheats
end

local function u32(v)
	return v % 0x100000000
end

local function execute(codes)
	local execution_status = true
	local offset = 0
	local data = 0

	local i = 1
	while i <= #codes do
		local word = codes[i]
		local codetype = bit.rshift(word, 28)
		local addr = bit.band(word, 0x0FFFFFFF)
		local constant = codes[i + 1]
		i = i + 2

		if codetype == 0xD then
			local sub = bit.rshift(word, 24)
			if sub == 0xD0 or sub == 0xD1 then
				-- D0: 条件を閉じる (nds-bootstrap 同様、全条件を閉じる) / D1: ループ実行 (未使用)
				execution_status = true
			elseif sub == 0xD2 then
				-- ループ実行 + レジスタクリア
				execution_status = true
				offset = 0
				data = 0
			elseif execution_status then
				local target = u32(constant + offset)
				if sub == 0xD3 then
					offset = u32(constant)
				elseif sub == 0xD4 then
					data = u32(data + constant)
				elseif sub == 0xD5 then
					data = u32(constant)
				elseif sub == 0xD6 then
					memory.writedword(target, data)
					offset = u32(offset + 4)
				elseif sub == 0xD7 then
					memory.writeword(target, bit.band(data, 0xFFFF))
					offset = u32(offset + 2)
				elseif sub == 0xD8 then
					memory.writebyte(target, bit.band(data, 0xFF))
					offset = u32(offset + 1)
				elseif sub == 0xD9 then
					data = memory.readdword(target)
				elseif sub == 0xDA then
					data = memory.readword(target)
				elseif sub == 0xDB then
					data = memory.readbyte(target)
				elseif sub == 0xDC then
					offset = u32(offset + constant)
				end
			end
		elseif codetype == 0xE then
			-- 範囲書き込み (条件不成立時も後続のペイロード行をスキップする)
			if execution_status then
				local target = u32(addr + offset)
				for k = 0, constant - 1 do
					local value = codes[i + math.floor(k / 4)]
					memory.writebyte(u32(target + k), bit.band(bit.rshift(value, k % 4 * 8), 0xFF))
				end
			end
			i = i + math.ceil(constant / 8) * 2
		elseif execution_status then
			-- 書き込み
			if codetype == 0x0 then
				memory.writedword(u32(addr + offset), constant)
			elseif codetype == 0x1 then
				memory.writeword(u32(addr + offset), bit.band(constant, 0xFFFF))
			elseif codetype == 0x2 then
				memory.writebyte(u32(addr + offset), bit.band(constant, 0xFF))
			-- 条件分岐 (32bit: addr == 0 のときだけ offset を参照)
			elseif codetype == 0x3 then
				local target = addr == 0 and offset or addr
				execution_status = memory.readdword(target) < constant
			elseif codetype == 0x4 then
				local target = addr == 0 and offset or addr
				execution_status = memory.readdword(target) > constant
			elseif codetype == 0x5 then
				local target = addr == 0 and offset or addr
				execution_status = memory.readdword(target) == constant
			elseif codetype == 0x6 then
				local target = addr == 0 and offset or addr
				execution_status = memory.readdword(target) ~= constant
			-- 条件分岐 (16bit + マスク: addr == 0 のときだけ offset を参照)
			elseif codetype >= 0x7 and codetype <= 0xA then
				local target = addr == 0 and offset or addr
				local value = bit.band(constant, 0xFFFF)
				local mask = bit.bxor(bit.rshift(constant, 16), 0xFFFF)
				local mem = bit.band(memory.readword(target), mask)
				if codetype == 0x7 then
					execution_status = mem < value
				elseif codetype == 0x8 then
					execution_status = mem > value
				elseif codetype == 0x9 then
					execution_status = mem == value
				elseif codetype == 0xA then
					execution_status = mem ~= value
				end
			-- メモリコピー ([offset] -> [addr], コピー先に offset は加算しない)
			elseif codetype == 0xF then
				for k = 0, constant - 1 do
					memory.writebyte(u32(addr + k), memory.readbyte(u32(offset + k)))
				end
			end
		end
	end
end

--- チート名の一覧に一致するチートだけを取り出す
---@param cheats table[]
---@param names string[]
---@return table[]
local function select_by_name(cheats, names)
	local by_name = {}
	for _, cheat in ipairs(cheats) do
		by_name[cheat.name] = cheat
	end

	local selected = {}
	for _, name in ipairs(names) do
		local cheat = by_name[name]
		if not cheat then
			error("Cheat not found: " .. name)
		end
		table.insert(selected, cheat)
	end
	return selected
end

--- 生成済み AR ファイルを読み込む
---@param path string
---@param names? string[] 実行するチート名 (省略時はすべて読み込む)
---@return table[]
function M.load(path, names)
	local cheats = read_codes(path)
	if not names then
		return cheats
	end
	return select_by_name(cheats, names)
end

--- チート 1 件を実行する
---@param cheat table
function M.exec(cheat)
	execute(cheat.codes)
end

--- AR コード列を直接実行する
---@param codes number[]
function M.execCodes(codes)
	execute(codes)
end

return M
