// Deterministic, synchronous task-difficulty classification.
// It must never block on the network: the engine wakes the agent right after
// the inbox insertion event that asks this module for an answer.

const GREETING_START_ZH =
  "你好|您好|嗨|哈喽|谢谢|多谢|感谢|好的|好|收到|明白|嗯|早安|午安|晚安|早上好|上午好|中午好|下午好|晚上好|周末愉快|辛苦了";
const GREETING_START_EN =
  "hi|hello|hey|thanks|thank you|ok|okay|good morning|good afternoon|good evening|good night|how are you(?: doing)?|how's it going|what's up";
const GREETING_RE = new RegExp(
  `^(?:${GREETING_START_ZH}|\\b(?:${GREETING_START_EN})\\b)[\\s\\S]{0,16}$`,
  "i",
);
// Only a message made entirely of greetings/acknowledgements may run with
// thinking disabled. A greeting followed by a real request stays a task.
const SOCIAL_TOKEN_PATTERNS = [
  "你好(?:呀|啊|哇|吗)?", "您好(?:呀|啊|哇|吗)?", "你们好", "嗨", "哈喽",
  "早上好", "上午好", "中午好", "下午好", "晚上好", "早安", "午安", "晚安", "周末愉快",
  "在吗", "在不在", "辛苦(?:了|啦)?",
  "(?:谢谢|多谢|感谢)(?:你|您|啦|了|呀|啊|喔|哦)?",
  "好(?:的|滴|嘞|呀|啊|哇|呢)?", "行(?:吧|啊|呀|了)?", "可以(?:的|了|呀|啊)?",
  "没问题", "没事(?:儿)?", "收到(?:了|啦)?", "明白(?:了|啦)?", "了解(?:了|啦)?", "知道了",
  "太棒了", "厉害(?:了|呀)?", "赞", "嗯+", "哦+", "哈+",
  "hi there", "hey there", "hello there", "hi", "hello", "hey",
  "good morning", "good afternoon", "good evening", "good night",
  "how are you(?: doing)?", "how's it going", "what's up",
  "thanks(?: a lot| so much| very much)?", "thank you(?: so much| very much)?",
  "no problem", "you're welcome", "got it", "sure", "of course",
  "yes", "yeah", "yep", "yup", "nope", "no", "okay", "ok", "great", "nice", "awesome",
];
const SOCIAL_MATCHERS = SOCIAL_TOKEN_PATTERNS.map((pattern) => new RegExp(pattern, "iuy"));
// Format characters (Cf) cover ZWJ emoji sequences, zero-width spaces and
// BOMs. They are visually part of the surrounding social token, not content.
const SEPARATOR_RE = /^[\s\p{P}\p{S}\p{M}\p{Cf}]$/u;
const NON_SEPARATOR_RE = /[^\s\p{P}\p{S}\p{M}\p{Cf}]/u;
const QUESTION_ZH_RE =
  /^(?:什么|为什么|怎么|如何|哪|谁|何时|是否|能否|可以吗|多少|几点|几号|几时|星期几|周几|多大|多高|多重|多远|多久)/;
const QUESTION_ZH_HINT_RE =
  /(?:什么|谁|哪|怎么|如何|何时|是否|能否|多少|几点|几号|几时|星期几|周几|多大|多高|多重|多远|多久)|吗\s*[？?]?\s*$|几\s*[？?]?\s*$/;
const QUESTION_EN_RE = /^(?:what|why|how|when|where|who|which|is|are|can|could|does|do)\b/i;
const TRANSFORM_ZH_RE = /^(?:请|麻烦|帮我|请帮我|帮忙|能不能|可以)?\s*(?:翻译|改写|润色|总结|概括|解释|说明)/;
const TRANSFORM_EN_RE =
  /^(?:please\s+|can you\s+|could you\s+)?(?:translate|rewrite|paraphrase|proofread|polish|summarize|explain|describe)\b/i;
const WORK_RE =
  /(?:修|改|写|编|画|做|生成|实现|创建|新建|添加|删除|删掉|移除|替换|移动|复制|查找|搜索|查一下|查下|读一下|打开|运行|执行|启动|停止|重启|安装|卸载|部署|提交|推送|合并|拆分|更新|升级|配置|设置|测试|验证|对比|比较|设计|规划|分析|调研|排查|调试|重构|迁移|集成|接入|发布|回滚|备份|恢复|优化|导出|导入|整理|检查|看一下|看看)|\b(?:fix|edit|create|build|implement|generate|write|draw|run|execute|start|stop|restart|install|uninstall|deploy|commit|push|delete|remove|move|copy|find|search|read|open|download|upload|save|configure|set up|test|verify|compare|design|plan|analyze|investigate|debug|refactor|migrate|integrate|release|rollback|backup|restore|optimize|update|add|patch|modify|check|inspect)\b/i;
const HARD_RE =
  /(?:架构|重构|迁移|排障|排查|调试|调研|研究|审计|系统设计|技术方案|方案设计|性能优化|安全审查|并发|分布式|算法|复杂|多步骤|从零|完整项目|端到端|大范围|跨模块|多个文件|整体设计|深入分析|规划|制定计划|做计划)|\b(?:architecture|refactor|migrat(?:e|ion)|debug|diagnose|investigate|research|audit|system design|technical design|proposal|strategy|complex|multi-step|end-to-end|cross-module|redesign|performance optimization|security review|concurrency|distributed|algorithm|planning)\b/i;
const CONTEXT_ZH_RE =
  /(?:上面|上述|上文|前面|刚才|之前|当前|继续|接着|然后呢|这里|那里|这儿|那儿|这句|这段|这个|那个|这些|那些|它|它们)/;
const CONTEXT_EN_RE =
  /\b(?:this|that|it|these|those|here|there|above|previous|earlier|continue)\b/i;
// A short follow-up that names a failure is usually about the current task,
// not a self-contained definition; keep it at normal instead of lowering it.
const FAILURE_ZH_RE = /(?:报错|出错|错误|失败|异常|崩溃|崩了|卡住|不动|不对|有问题|错了)/;
const FAILURE_EN_RE =
  /\b(?:error|errors|fail|fails|failed|failing|failure|broken|crash|crashed|stuck|wrong|not\s+working)\b/i;
const CODE_RE = /```|`[^`\n]+`|https?:\/\//i;
const MAX_SIMPLE_CHARS = 160;

/** Collapse horizontal whitespace while preserving meaningful line breaks. */
function compact(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function hasCodeShape(text) {
  if (CODE_RE.test(text)) return true;
  const commandLines = text.split("\n").filter((line) => /^\s*(?:[$>#] |\d+[.)]\s)/.test(line));
  return commandLines.length >= 4;
}

/**
 * Decide whether a whole message consists only of social tokens and
 * punctuation/whitespace. A small reachability scan avoids the exponential
 * backtracking a repeated alternation shows on long runs (for example
 * hundreds of repeated "哈" characters).
 */
function looksTrivial(text) {
  if (text === "" || !NON_SEPARATOR_RE.test(text)) return false;
  const reachable = new Uint8Array(text.length + 1);
  const queue = [0];
  reachable[0] = 1;
  while (queue.length > 0) {
    const index = queue.pop();
    if (index === text.length) return true;
    const char = String.fromCodePoint(text.codePointAt(index));
    if (SEPARATOR_RE.test(char)) {
      const next = index + char.length;
      if (!reachable[next]) {
        reachable[next] = 1;
        queue.push(next);
      }
      continue;
    }
    for (const matcher of SOCIAL_MATCHERS) {
      matcher.lastIndex = index;
      const match = matcher.exec(text);
      if (match === null) continue;
      const next = index + match[0].length;
      if (next > index && !reachable[next]) {
        reachable[next] = 1;
        queue.push(next);
      }
    }
  }
  return false;
}

function looksContextDependent(text) {
  return (
    CONTEXT_ZH_RE.test(text) ||
    CONTEXT_EN_RE.test(text) ||
    FAILURE_ZH_RE.test(text) ||
    FAILURE_EN_RE.test(text)
  );
}

function looksSimple(text) {
  if (text.length > MAX_SIMPLE_CHARS) return false;
  if (/\n/.test(text)) return false;
  if (looksContextDependent(text)) return false;
  if (CODE_RE.test(text)) return false;
  if (WORK_RE.test(text)) return false;
  if (GREETING_RE.test(text)) return true;
  if (TRANSFORM_ZH_RE.test(text) || TRANSFORM_EN_RE.test(text)) return true;
  if (
    QUESTION_ZH_RE.test(text) ||
    QUESTION_ZH_HINT_RE.test(text) ||
    QUESTION_EN_RE.test(text) ||
    /[?？]\s*$/.test(text)
  ) {
    return true;
  }
  return false;
}

function looksHard(text) {
  if (text.length > 400) return true;
  if (hasCodeShape(text) && text.split("\n").length >= 4) return true;
  if (!HARD_RE.test(text)) return false;
  // A short, purely definitional question is not an implementation request.
  // Keep it out of the top tier unless it also carries an ordinary work verb.
  if ((QUESTION_ZH_RE.test(text) || QUESTION_EN_RE.test(text)) && text.length <= 80 && !WORK_RE.test(text)) {
    return false;
  }
  return true;
}

/**
 * Classify one user message. The default is intentionally conservative:
 * unknown or borderline tasks use the normal high tier, never the low tier.
 *
 * @param {{ text?: string, hasAttachments?: boolean, planMode?: boolean }} input
 * @returns {{ difficulty: "hard" | "normal" | "simple" | "trivial", reason: string }}
 */
export function classifyTask(input = {}) {
  const text = compact(input.text);
  if (input.planMode === true) return { difficulty: "hard", reason: "plan-mode" };
  if (text !== "" && looksHard(text)) return { difficulty: "hard", reason: "complex-task" };
  if (input.hasAttachments === true) return { difficulty: "normal", reason: "with-attachments" };
  if (text !== "" && looksTrivial(text)) return { difficulty: "trivial", reason: "small-talk" };
  // Do not lower a short conceptual question that mentions a complex topic.
  // The top-tier keyword check above has already decided whether the request
  // itself is a complex one.
  if (text !== "" && !HARD_RE.test(text) && looksSimple(text)) {
    return { difficulty: "simple", reason: "simple-task" };
  }
  if (text === "") return { difficulty: "normal", reason: "empty" };
  return { difficulty: "normal", reason: "normal-task" };
}

export const difficultyLabels = {
  trivial: { zh: "不思考", en: "Off" },
  hard: { zh: "最高", en: "Highest" },
  normal: { zh: "高", en: "High" },
  simple: { zh: "低", en: "Low" },
};

export const reasonLabels = {
  "model-judge": { zh: "模型判断", en: "Model judge" },
  "plan-mode": { zh: "计划模式", en: "Plan mode" },
  "complex-task": { zh: "复杂任务", en: "Complex task" },
  "with-attachments": { zh: "带附件", en: "With attachments" },
  "small-talk": { zh: "简单寒暄", en: "Small talk" },
  "simple-task": { zh: "简单任务", en: "Simple task" },
  "normal-task": { zh: "普通任务", en: "Normal task" },
  empty: { zh: "空消息", en: "Empty message" },
};
