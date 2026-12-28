/**
 * 面板软件官方 logo。
 *
 * 按「支持的面板」区分（不是按供应商名字）：同一个 New API 站点不管叫什么，
 * 用的都是 New API 的图标，这样一眼能看出插件认成了什么。
 *
 * 资源都取自各项目官方仓库 / 官网，内联成 data URI 打包进组件，
 * 不额外请求网络，也不依赖宿主的静态资源目录。
 */
import deepseekSvg from './assets/logos/deepseek.svg?raw';
import sub2apiSvg from './assets/logos/sub2api.svg?raw';
import newapiPng from './assets/logos/newapi.png?inline';
import cpaSvg from './assets/logos/cpa.svg?raw';

/** 把 SVG 源码转成可直接放在 <img src> 的 data URI（encodeURIComponent 比 base64 更小且可读）。 */
function svgDataUri(source: string): string {
	const cleaned = source
		.replace(/<\?xml[^>]*\?>/g, '')
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	return `data:image/svg+xml,${encodeURIComponent(cleaned)}`;
}

const DEEPSEEK = svgDataUri(deepseekSvg);
const SUB2API = svgDataUri(sub2apiSvg);
const NEWAPI = newapiPng;
// CliProxyAPI 没有发布官方 logo（仓库 assets/logo 里只有各模型厂商图标，
// 另两个 SVG 是合作方品牌）。这个标识是自绘的：多条订阅汇聚到一个 API 出口，
// 只用来在列表里区分「CPA 类实例」，不代表官方视觉。
const CPA = svgDataUri(cpaSvg);

export type Scheme = 'deepseek' | 'newapi' | 'sub2api' | 'cpa' | string | null;

/** 面板类型 → { src, label }；认不出时返回 null（由调用方显示占位）。 */
export function logoFor(scheme: Scheme): { src: string; label: string } | null {
	if (scheme === 'deepseek') return { src: DEEPSEEK, label: 'DeepSeek' };
	if (scheme === 'newapi') return { src: NEWAPI, label: 'New API' };
	if (scheme === 'sub2api') return { src: SUB2API, label: 'Sub2API' };
	if (scheme === 'cpa') return { src: CPA, label: 'CPA' };
	return null;
}
