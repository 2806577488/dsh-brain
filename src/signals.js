/**
 * 深月桌面脑：一轮用户文本的情绪/意图信号（纯函数，零依赖）。
 *
 * 只做关键词判断，供情绪层与人格层共用：用户累了 / 烦了 / 开心 / 道谢 / 提问 /
 * 在聊工作 / 难过；以及消息长短。不调用模型。
 */

/** 词表：每类信号的关键词。 */
const SIGNALS = Object.freeze({
  tired: ['累', '困', '熬夜', '加班', '睡不着', '失眠', '好忙', '忙死', '撑不住', '疲惫', '没力气'],
  frustrated: ['烦', '讨厌', '崩溃', '焦虑', '压力', '无语', '生气', '气死', '受不了', '郁闷', '算了'],
  joy: ['开心', '高兴', '太好了', '哈哈', '好耶', '成功', '搞定', '下班', '爽', '舒服'],
  thanks: ['谢谢', '感谢', '厉害', '好棒', '真棒', '漂亮', '可爱', '帮大忙', '辛苦了'],
  sad: ['难过', '伤心', '哭', '失望', '委屈', '孤单'],
  work: ['工作', '代码', '项目', '直播', '考试', '需求', '上线', '部署', '报告', '文档', '面试', '开会', '任务'],
})

/**
 * 否定前缀：命中词前面紧挨着这些词时，视为被否定（「不累」不是累）。
 * 长的放前面，先匹配「不怎么 / 并不 / 不太」这类两字以上的组合。
 * 注意：**不含「别」**——「别」更多是祈使（别烦我 / 别急），当否定会把真实情绪判反。
 */
const NEGATION_PREFIXES = Object.freeze([
  '不怎么',
  '毫不',
  '並不',
  '并不',
  '不太',
  '才不',
  '不',
  '没',
  '无',
  '未',
  '非',
])

/**
 * 以否定字结尾但其实不是否定的常见词（「特别累」「个别烦」）。
 * 目前列表里已没有单字「别」，这里留作后续加前缀时的防误伤白名单。
 */
const NON_NEGATION_WORDS = Object.freeze(['特别', '个别', '分别'])

/** 小写化后的词表（英文关键词预留）。 */
function hit(text, words) {
  const lower = text.toLowerCase()
  for (const word of words) {
    const needle = word.toLowerCase()
    const asciiWord = /^[a-z]+$/u.test(needle)
    let from = 0
    while (from <= lower.length) {
      const index = lower.indexOf(needle, from)
      if (index < 0) break
      const before = index > 0 ? lower[index - 1] : ''
      const after = lower[index + needle.length] ?? ''
      // 英文词要词边界：避免 work 命中 homework、test 命中 latest。
      if (asciiWord && (/[a-z0-9]/u.test(before) || /[a-z0-9]/u.test(after))) {
        from = index + 1
        continue
      }
      if (!negatedAt(lower, index)) return true
      from = index + 1
    }
  }
  return false
}

/** 命中位置 index 前紧挨的 1–3 个字是否是「不 / 没 / 不太 / 并不 …」。 */
function negatedAt(text, index) {
  for (const pattern of NON_NEGATION_WORDS) {
    const start = index - pattern.length
    if (start >= 0 && text.startsWith(pattern, start)) return false
  }
  for (const prefix of NEGATION_PREFIXES) {
    const start = index - prefix.length
    if (start >= 0 && text.startsWith(prefix, start)) return true
  }
  return false
}

/**
 * 分析一轮用户输入。
 * @param {string} text 用户消息。
 * @returns {{ids: string[], tired: boolean, frustrated: boolean, joy: boolean, thanks: boolean, sad: boolean, work: boolean, question: boolean, longInput: boolean, shortInput: boolean}}
 */
export function analyzeUserText(text) {
  const value = String(text ?? '')
  const ids = []
  const result = {
    ids,
    tired: hit(value, SIGNALS.tired),
    frustrated: hit(value, SIGNALS.frustrated),
    joy: hit(value, SIGNALS.joy),
    thanks: hit(value, SIGNALS.thanks),
    sad: hit(value, SIGNALS.sad),
    work: hit(value, SIGNALS.work),
    question: /[?？]/u.test(value) || /(?:吗|呢|么)\s*$/u.test(value.trim()),
    longInput: value.length > 120,
    shortInput: value.trim().length > 0 && value.trim().length <= 3,
  }
  for (const key of ['tired', 'frustrated', 'joy', 'thanks', 'sad', 'work']) {
    if (result[key]) ids.push(key)
  }
  if (result.question) ids.push('question')
  return result
}

/** 给情绪/人格层用的「被夸」判断（道谢/称赞）。 */
export function isPraised(text) {
  const analysis = analyzeUserText(text)
  return analysis.thanks
}
