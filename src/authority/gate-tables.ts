export const readOnly = new Set(["cat","ls","stat","head","tail","wc","du","md5sum","sha1sum","sha256sum","shasum","strings","grep","echo","printf","cmp","test","[","realpath","readlink","basename","dirname","hexdump","od"]);
export const gitRead = new Set(["diff","log","show","blame","grep","status","ls-files","cat-file","shortlog","rev-parse","reflog","describe"]);
type Reader = readonly [string, string, string, string];
type Wrapper = readonly [string, string, string, string, string, string, string];
export const readerFlags: Readonly<Record<string, Reader>> = {
  sort: ["bcCdfghiMmnrRsuVz","kStT","reverse numeric-sort general-numeric-sort human-numeric-sort ignore-case ignore-leading-blanks ignore-nonprinting dictionary-order unique stable merge check month-sort random-sort version-sort zero-terminated","key field-separator buffer-size temporary-directory parallel batch-size"],
  rg: ["aiInNsSvwxcHlLoqUuFPpVb0.","efgmtTABCMjdrE","hidden no-ignore no-ignore-vcs no-ignore-parent files files-with-matches files-without-match count count-matches line-number no-line-number ignore-case smart-case case-sensitive fixed-strings word-regexp line-regexp invert-match only-matching quiet no-heading heading with-filename no-filename json column no-messages follow text multiline unrestricted pcre2 stats vimgrep trim null sort-files binary no-binary no-config","glob iglob type type-not max-depth max-count max-filesize context after-context before-context color regexp file replace threads encoding sort sortr max-columns"],
  bat: ["nApPufds","lrHm","plain number show-all diff no-config unbuffered force-colorization squeeze-blank","language style color theme line-range highlight-line paging decorations wrap tabs terminal-width map-syntax"],
  batcat: ["nApPufds","lrHm","plain number show-all diff no-config unbuffered force-colorization squeeze-blank","language style color theme line-range highlight-line paging decorations wrap tabs terminal-width map-syntax"],
  diff: ["abBcdeEfHiNnpqrsTtuwyZ","CUDFILWxXS","brief unified context recursive new-file text ignore-case ignore-all-space ignore-space-change ignore-blank-lines side-by-side report-identical-files minimal speed-large-files strip-trailing-cr expand-tabs initial-tab ed normal suppress-common-lines show-c-function color","unified context label width exclude ignore-matching-lines tabsize"],
  file: ["bcdhiIkLnNprsvzZ","fmeFP","brief mime mime-type mime-encoding dereference no-dereference keep-going special-files uncompress","files-from magic-file separator"],
};
export const wrapperFlags: Readonly<Record<string, Wrapper>> = {
  sudo: ["ABbEeHiKklnPSsVvN","ughpCTURtDrc","","askpass background bell preserve-env login non-interactive reset-timestamp stdin shell validate version remove-timestamp list set-home edit","user group host prompt close-from command-timeout other-user chroot chdir role type","DR","chdir chroot"],
  env: ["i0v","uCSPa","","ignore-environment null debug list-signal-handling","unset chdir split-string argv0 block-signal default-signal ignore-signal","C","chdir"],
  nice: ["0123456789","n","","","adjustment","",""],
  timeout: ["fpv","sk","","foreground preserve-status verbose","signal kill-after","",""],
  xargs: ["0prtxoh","InLPsdEaJRS","iel","null no-run-if-empty verbose interactive exit open-tty show-limits replace eof","max-args max-lines max-procs max-chars delimiter arg-file","",""],
  chrt: ["bfiomrRv","","","batch fifo idle other rr reset-on-fork","","",""],
  ionice: ["t","cnpPu","","ignore","class classdata pid pgid uid","",""],
  taskset: ["cp","","","cpu-list pid","","",""],
  stdbuf: ["","ioe","","","input output error","",""],
  time: ["apvV","fo","","append portability verbose","format output","",""],
  command: ["pvV","","","","","",""],
  exec: ["cl","a","","","","",""],
  setsid: ["cfwV","","","ctty fork wait","","",""],
};
