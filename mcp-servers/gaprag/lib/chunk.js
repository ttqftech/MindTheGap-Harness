/**
 * 纯文本切分。产出的是一组「切片」对象，每个切片带正文、在原文中的字符区间，
 * 以及可选的标题路径（markdown 策略才有）。
 *
 * 背景：embedding 模型对输入长度有限制，且长文直接整段编码会让向量变成
 * 「什么都沾一点」的平均值。所以入库前必须切成几百字一段。切法不同，
 * 检索命中率差别很大 —— 所以这里做成可选的两种策略，交给用户在界面上试。
 *
 * 做法：
 *   - size：按字符数定长，但优先在段落 / 换行 / 句末标点处断开，不硬切词语；
 *     overlap 让相邻切片共享一段尾部，避免答案正好跨在切缝上。
 *   - markdown：按标题切，标题层级 ≤ maxLevel 的地方开新块；一块仍然过长时
 *     退化成 size 策略二次切，并保留同一标题路径。
 *
 * 边界：不做分词、不做清洗（换行归一化在 readDocument 里做）；不碰 embedding。
 */

/** 句末标点：中文和西文都要认，硬切会毁掉语义的地方优先在这里断开 */
const SENTENCE_ENDS = ['。', '！', '？', '；', '. ', '! ', '? ', '; ', '\n'];

/**
 * 按字符数切分，尽量落在自然边界上。
 * @param {string} text 原文
 * @param {{ size?: number, overlap?: number }} options
 * @returns {Array<{ index: number, text: string, start: number, end: number }>}
 */
export function chunkBySize(text, options = {}) {
	// 太小会切碎语义，太大会超出模型窗口；600~1200 是中文的常用区间
	const size = clampInt(options.size, 200, 8000, 800);
	// overlap 必须小于 size，否则游标不前进会死循环
	const overlap = clampInt(options.overlap, 0, Math.floor(size * 0.8), 120);

	const chunks = [];
	let cursor = 0;

	while (cursor < text.length) {
		const hardEnd = Math.min(cursor + size, text.length);
		let end = hardEnd;

		// 在切点前的 30% 范围内找自然边界；找不到就硬切（长表格 / 无标点长串会遇到）
		if (hardEnd < text.length) {
			const lookback = Math.floor(size * 0.3);
			const floor = hardEnd - lookback;
			let best = -1;
			for (let probe = hardEnd; probe > floor; probe--) {
				const slice = text.slice(probe - 2, probe + 1);
				if (SENTENCE_ENDS.some((token) => slice.includes(token))) {
					best = probe;
					break;
				}
			}
			if (best > floor) end = best;
		}

		const piece = text.slice(cursor, end).trim();
		if (piece) chunks.push({ index: chunks.length, text: piece, start: cursor, end });

		if (end >= text.length) break;
		// 下一块回退 overlap，但必须至少前进 1 个字符，否则原地打转
		cursor = Math.max(end - overlap, cursor + 1);
	}

	return chunks;
}

/**
 * 按 markdown 标题切分。
 * 每个块带 heading（形如「h1 一级 / h2 二级」），检索结果里能告诉模型这段话出自哪一节。
 * @param {string} text 原文
 * @param {{ maxLevel?: number, maxSize?: number }} options
 * @returns {Array<{ index: number, text: string, start: number, end: number, heading?: string }>}
 */
export function chunkByMarkdown(text, options = {}) {
	// 默认按 h1/h2 切：到 h3 就切会碎成一堆小片，而 h1 单独切又常常过长
	const maxLevel = clampInt(options.maxLevel, 1, 6, 2);
	const maxSize = clampInt(options.maxSize, 200, 8000, 1500);

	const lines = text.split('\n');
	const blocks = [];
	/** 当前标题路径，按层级下标直接赋值，跳级时中间补空 */
	const stack = [];
	let current = null;
	let offset = 0;

	const flush = (endOffset) => {
		if (!current) return;
		const body = current.lines.join('\n').trim();
		if (body) {
			blocks.push({
				text: body,
				start: current.start,
				end: endOffset,
				heading: stack.filter(Boolean).join(' / ') || undefined,
			});
		}
		current = null;
	};

	for (const line of lines) {
		const lineStart = offset;
		offset += line.length + 1; // +1 是被 split 吃掉的那个 '\n'

		const match = /^(#{1,6})\s+(.*)$/.exec(line);
		if (match && match[1].length <= maxLevel) {
			flush(lineStart);
			const level = match[1].length;
			stack.length = level;
			stack[level - 1] = `${'#'.repeat(level)} ${match[2].trim()}`;
			current = { start: lineStart, lines: [line] };
			continue;
		}

		if (!current) current = { start: lineStart, lines: [] };
		current.lines.push(line);
	}
	flush(text.length);

	// 过长的块二次切分：复用定长策略，但继承 heading
	const output = [];
	for (const block of blocks) {
		if (block.text.length <= maxSize) {
			output.push(block);
			continue;
		}
		for (const sub of chunkBySize(block.text, { size: maxSize, overlap: Math.floor(maxSize * 0.1) })) {
			output.push({
				text: sub.text,
				// 二次切分后的区间换算回原文坐标，方便将来做「跳到原文」
				start: block.start + sub.start,
				end: block.start + sub.end,
				heading: block.heading,
			});
		}
	}

	return output.map((chunk, index) => ({ index, ...chunk }));
}

/**
 * 切分入口：把策略名和参数统一成一次调用。
 * @param {string} text
 * @param {{ strategy?: string, size?: number, overlap?: number, maxLevel?: number, maxSize?: number }} options
 */
export function chunkText(text, options = {}) {
	const strategy = options.strategy === 'markdown' ? 'markdown' : 'size';
	const chunks = strategy === 'markdown' ? chunkByMarkdown(text, options) : chunkBySize(text, options);
	// 丢掉空白块，并重排 index，避免 embedding 与切片错位
	return chunks.filter((chunk) => chunk.text.trim().length > 0).map((chunk, index) => ({ ...chunk, index }));
}

function clampInt(value, min, max, fallback) {
	const num = Number(value);
	if (!Number.isFinite(num)) return fallback;
	return Math.min(max, Math.max(min, Math.round(num)));
}
