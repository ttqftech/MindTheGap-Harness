/**
 * 输入框占位符的名言轮播。
 *
 * 它不是一个组件（不产出 JSX），而是一个**返回 Accessor 的工厂**：调用方拿到的 `placeholderQuote()` 直接塞进 `placeholder={...}` 就行 —— Solid 的 JSX 表达式天然追踪 signal，换一条会自动写回 DOM。
 *
 * 必须在组件 setup（或其它有 owner 的作用域）里调用，否则 `onCleanup` 无处挂载，定时器会泄漏。
 */
import { createSignal, onCleanup, type Accessor } from 'solid-js';

/**
 * 按时段返回问候语（「早上好」「下午好」……）。
 *
 * 之所以做成函数而不是常量：`QUOTES` 在模块加载时就被求值了，如果直接写字符串，
 * 问候语会永远停在应用启动的那一刻；动态文案必须在**每次取用**时现算。
 * `date` 参数留给测试与特殊场景，平时不用传。
 */
export function getTimeGreeting(date: Date = new Date()): string {
	const hour = date.getHours();
	if (hour < 5) return '🥱太阳都晒到地球对面去了';
	if (hour < 9) return '🥱早上好';
	if (hour < 11) return '上午好';
	if (hour < 13) return '中午好';
	if (hour < 18) return '下午好';
	if (hour < 23) return '晚上好';
	return '太阳都晒到地球对面去了';
}

/**
 * 轮播池：前几条是彩蛋，后面是名言（格式「正文 —— 作者」）。
 *
 * 做成函数而不是常量，是为了让问候语这类**随时间变化**的句子在每次取用时现算；
 * 若写成模块级常量，文案会冻结在应用启动的那一刻。
 */
function getQuotes(): string[] {
	return [
		'许下你的愿望……',
		'这次又来许什么愿望？',
		'咕咕嘎嘎……',
		'输入你的问题……',
		'这里是神龟许愿池……',
		'点击发送以毁灭世界……',
		'点击发送以拯救世界……',
		'点击发送以启动显卡风扇……',
		'点击发送以制造二氧化碳……',
		'滚滚长江东逝水',
		'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat',
		'这是一段示例文本',
		'我能吞下玻璃而不伤身体。',
		`${getTimeGreeting()}，这回又想到什么点子用来浪费地球上的电力啦？`,
		getTimeGreeting(),
		'求知若饥，虚心若愚。 —— 史蒂夫·乔布斯',
		'我唯一知道的，就是我一无所知。 —— 苏格拉底',
		'人是万物的尺度。 —— 普罗泰戈拉',
		'知识就是力量。 —— 弗朗西斯·培根',
		'想象力比知识更重要。 —— 爱因斯坦',
		'如果你不能简单地解释一件事，说明你还没真正理解它。 —— 爱因斯坦',
		'人生如同骑自行车，要保持平衡就得不断前行。 —— 爱因斯坦',
		'我们都在阴沟里，但仍有人仰望星空。 —— 奥斯卡·王尔德',
		'生活中不是缺少美，而是缺少发现美的眼睛。 —— 罗丹',
		'世界上只有一种英雄主义，就是看清生活的真相后依然热爱生活。 —— 罗曼·罗兰',
		'一个人可以被毁灭，但不能被打败。 —— 海明威',
		'生活总是让我们遍体鳞伤，但那些受伤的地方终将成为我们最强壮的地方。 —— 海明威',
		'简单是可靠的先决条件。 —— 迪杰斯特拉',
		'程序 = 数据结构 + 算法。 —— 尼克劳斯·维尔特',
		'任何足够先进的技术都与魔法无异。 —— 阿瑟·克拉克',
		'预测未来最好的方式就是创造未来。 —— 彼得·德鲁克',
		'唯一不变的，是变化本身。 —— 赫拉克利特',
		'我不同意你的观点，你也没有说话的权利，but you can speak another language...',
		'自由不是想做什么就做什么，而是不想做什么就不做什么。 —— 康德',
		'人生而自由，却无往不在枷锁之中。 —— 卢梭',
		'己所不欲，勿施于人。 —— 孔子',
		'学而不思则罔，思而不学则殆。 —— 孔子',
		'三人行，必有我师焉。 —— 孔子',
		'知之为知之，不知为不知，是知也。 —— 孔子',
		'吾生也有涯，而知也无涯。 —— 庄子',
		'不积跬步，无以至千里。 —— 荀子',
		'业精于勤，荒于嬉；行成于思，毁于随。 —— 韩愈',
		'路漫漫其修远兮，吾将上下而求索。 —— 屈原',
		'海内存知己，天涯若比邻。 —— 王勃',
		'宝剑锋从磨砺出，梅花香自苦寒来。 —— 《警世贤文》',
		'种一棵树最好的时间是十年前，其次是现在。 —— 谚语',
	];
}

/** 轮播间隔 */
const INTERVAL_MS = 10_000;

/**
 * 随机起步，之后每 INTERVAL_MS 换一条，且保证不与上一条重复（重掷若干次，极端情况下放弃去重）。
 * 返回的是 Accessor，不是 signal 本体 —— 调用方只需读，不需要写。
 */
export function createPlaceholderQuote(): Accessor<string> {
	const pick = () => {
		const quotes = getQuotes();
		return quotes[Math.floor(Math.random() * quotes.length)];
	};
	const [quote, setQuote] = createSignal(pick());
	const timer = setInterval(() => {
		setQuote((prev) => {
			for (let attempt = 0; attempt < 8; attempt++) {
				const next = pick();
				if (next !== prev) return next;
			}
			return prev;
		});
	}, INTERVAL_MS);
	onCleanup(() => clearInterval(timer));
	return quote;
}