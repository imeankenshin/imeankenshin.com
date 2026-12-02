import LinkCard from "./LinkCard.astro";

// EmDash がこの名前のエクスポートを <PortableText> の描画コンポーネントに足す
export const blockComponents = {
	linkCard: LinkCard,
};
