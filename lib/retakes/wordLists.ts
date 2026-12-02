/** Word lists behind the retake detectors' false-positive guards. */

/**
 * Words people repeat on purpose. Pooled across languages: the transcript
 * language setting isn't always right (imports), and the overlap is harmless.
 */
export const INTENTIONAL_WORDS = new Set([
  // English
  "very", "really", "so", "much", "many", "more", "no", "nope", "yes", "yeah",
  "yep", "ok", "okay", "bye", "hi", "hey", "ha", "hah", "haha", "hahaha", "ho",
  "go", "come", "please", "well", "wow", "oh", "thanks", "sorry", "now",
  "again", "far", "knock", "chop", "tick", "tock", "boom", "bla", "blah",
  "right", "sure", "fine", "wait", "stop", "quick", "run", "never", "yay",
  // Spanish
  "muy", "sí", "si", "ya", "adiós", "chao", "chau", "gracias", "vale", "bueno",
  "claro", "vamos", "dale", "corre", "rápido", "poco", "jaja", "jajaja",
  // French
  "très", "non", "oui", "ouais", "bon", "allez", "vite", "merci", "voilà",
  "salut", "tiens", "bref", "là",
  // German
  "sehr", "nein", "ja", "jaja", "tschüss", "danke", "gut", "los", "schnell",
  "genau", "doch", "nee", "ne", "na", "hallo",
  // Portuguese
  "muito", "não", "sim", "tchau", "obrigado", "obrigada", "beleza", "vai",
  "anda", "isso", "kkk", "rs",
  // Swedish
  "mycket", "nej", "jo", "hej", "hejdå", "tack", "bra", "precis", "kom",
  // Chinese (whole tokens)
  "谢谢", "好", "好的", "对", "对的", "是", "是的", "不", "不是", "没有", "拜拜",
  "再见", "快", "走", "来", "哈", "哈哈", "行", "嗯",
]);

/** Phrases people repeat on purpose ("thank you, thank you"). */
export const INTENTIONAL_PHRASES = new Set([
  "thank you", "come on", "bye bye", "oh my", "go go", "hurry up", "here we go",
  "muchas gracias", "merci beaucoup", "vielen dank", "muito obrigado",
  "muito obrigada", "tack så mycket", "allez allez",
]);

/**
 * Words that are often doubled grammatically ("I know that that works",
 * "die Frau, die die Zeitung liest", "nous nous sommes"). Only flagged when
 * a comma or dash marks the first copy as a stumble.
 */
export const GRAMMATICAL_DOUBLES = new Set([
  "that", "had", "is", "do", "die", "der", "das", "dass", "nous", "vous",
  "que", "det", "la",
]);

/**
 * Single Han characters doubled as a stutter rather than as reduplication
 * (妈妈, 看看, 慢慢 are words; 我我 is a stumble). Pronouns and a few
 * sentence-openers only.
 */
export const CJK_STUTTER_CHARS = new Set([
  "我", "你", "他", "她", "它", "这", "那", "就", "在", "有", "要", "会",
]);

/** Spoken digits: phone numbers and codes repeat them ("five five five"). */
export const NUMBER_WORDS = new Set([
  "zero", "oh", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "cero", "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez",
  "zéro", "deux", "trois", "quatre", "cinq", "sept", "huit", "neuf", "dix",
  "null", "eins", "zwei", "drei", "vier", "fünf", "sechs", "sieben", "acht", "neun", "zehn",
  "um", "dois", "duas", "três", "quatro", "seis", "sete", "oito", "nove", "dez",
  "noll", "två", "tre", "fyra", "fem", "sex", "sju", "åtta", "nio", "tio",
  "零", "一", "二", "两", "三", "四", "五", "六", "七", "八", "九", "十",
]);

/** Coordinating conjunctions: a clause starting after one is a list item, not a restart. */
export const CONJUNCTIONS = new Set([
  "and", "or", "but", "nor", "y", "e", "o", "u", "ni", "pero", "et", "ou",
  "mais", "und", "oder", "aber", "sondern", "mas", "och", "eller", "men",
  "和", "或", "或者", "但是", "而且", "还有",
]);
