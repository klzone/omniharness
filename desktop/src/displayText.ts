// 展示层去掉宿主内部的记录/任务引用编号（#wr-… / #t-…）。
//
// 编号仍然保留在文件里：摘要、复盘的校验依赖它们（正文必须引用真实存在
// 的记录，否则整份拒绝）。这里只影响界面渲染与导出，不改存储、不改校验。

const REF_TOKEN = "#(?:wr|t)-[0-9a-zA-Z-]+";
const REF_RE = new RegExp(REF_TOKEN, "g");
const REF_LIST_INNER = `(?:(?:见|详见|参见|依据|来源|引用)[：:\\s]*)?${REF_TOKEN}(?:[\\s、,，;；/]*${REF_TOKEN})*`;

// 整组纯编号括号：如（#wr-1、#wr-2）、（见 #wr-1）、(#t-1, #t-2)、[#wr-1]
const PAREN_CN_RE = new RegExp(`（\\s*${REF_LIST_INNER}\\s*）`, "g");
const PAREN_EN_RE = new RegExp(`\\(\\s*${REF_LIST_INNER}\\s*\\)`, "g");
const BRACKET_EN_RE = new RegExp(`\\[\\s*${REF_LIST_INNER}\\s*\\]`, "g");
const BRACKET_CN_RE = new RegExp(`【\\s*${REF_LIST_INNER}\\s*】`, "g");

/** 去掉引用编号，并彻底清理因此留下的空括号、孤立顿号与多余空白。 */
export function stripRecordRefs(text: string): string {
  if (!text) return text;
  return text
    .replace(PAREN_CN_RE, "")
    .replace(PAREN_EN_RE, "")
    .replace(BRACKET_EN_RE, "")
    .replace(BRACKET_CN_RE, "")
    .replace(REF_RE, "")
    // 清理混合括号内删掉编号后残留的首尾标点，如「（已逾期，）」「（、已逾期）」
    .replace(/（[\s、,，;；/：:]+/g, "（")
    .replace(/[\s、,，;；/：:]+）/g, "）")
    .replace(/\([\s、,，;；/：:]+/g, "(")
    .replace(/[\s、,，;；/：:]+\)/g, ")")
    // 清理彻底变空的括号
    .replace(/（\s*）/g, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\[\s*\]/g, "")
    .replace(/【\s*】/g, "")
    // 清理连续顿号与标点前多余空格
    .replace(/、{2,}/g, "、")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([，。；、）！？：])/g, "$1")
    .replace(/[ \t]+$/gm, "");
}
