import XPost from "./XPost.astro";

// EmDash がこの名前のエクスポートを <PortableText> の描画コンポーネントに足す
export const blockComponents = {
	xPost: XPost,
};
