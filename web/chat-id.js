// Shared by the composer preview and the server. Do not interpret an arbitrary
// UUID in a log, a ticket or a URL as permission to look up history.
const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const wrapped = '["\\u0060\\u0027“‘(\\[<]*(' + uuid + ')(?![\\w-])';
const labelled = new RegExp('\\b(?:chat|conversation|session)(?:[\\s_-]+id)?(?:\\s+is)?[\\s:#=]+' + wrapped, 'i');
const requested = new RegExp('\\b(?:reference|refer to|look back at)\\s+' + wrapped, 'i');
const trailingLabel = new RegExp('^\\s*' + wrapped + '[^\\n]{0,160}\\b(?:chat|conversation|session)\\b', 'i');
const leading = new RegExp('^\\s*' + wrapped + '["\\u0060\\u0027”’\\])>]*(?=\\s*(?:$|[:–—,]|-\\s)|\\s+(?:please|can you|could you|look|read|review|continue|summarize|what|use|reference)\\b)', 'i');

export function chatReference(text) {
  return (labelled.exec(text) ?? requested.exec(text) ?? leading.exec(text) ?? trailingLabel.exec(text))?.[1].toLowerCase();
}
