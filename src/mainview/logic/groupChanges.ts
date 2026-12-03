/**
 * 讨论组关系的常驻订阅：让每个窗口都能立刻看到建组 / 加人 / 移出 / 解散。
 *
 * 背景：组关系每次落盘都会广播 `groups_changed`，但 per-conversation 的 SSE 订阅只在有 run
 * 或组内成员时才建立，空闲窗口一条连接都没有 —— 只靠那些订阅，别的窗口会一直看到旧列表。
 *
 * 做法：应用启动时建一条不带 `conversationId` 的常驻 SSE，收到事件就调
 * `syncConversationList()`（它同时拉会话列表与 `state.groups`）。不按用户过滤，所有登录连接一视同仁。
 *
 * 边界：只负责同步，不改组数据、不做权限判断；事件落到 per-conversation 订阅时由
 * `runController.handleStreamEvent` 提前丢掉，不会被当成「这个会话有 run 在飞」。
 */

import { subscribeStream } from '@mainview/bridges/agentBridge';
import { syncConversationList } from '@mainview/stores';

export function initGroupChangeStream(): void {
	subscribeStream('', (event) => {
		if (event.type === 'groups_changed') void syncConversationList();
	});
}
