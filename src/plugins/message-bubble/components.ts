import MessageBubble from "./MessageBubble.astro";

// EmDash がこの名前のエクスポートを <PortableText> の描画コンポーネントに足す
export const blockComponents = {
	messageBubble: MessageBubble,
};
