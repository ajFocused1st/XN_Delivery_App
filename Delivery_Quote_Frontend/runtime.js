// A paired Render staging site uses the matching backend suffix, for example
// delivery-quote-frontend-v2 -> delivery-quote-backend-v2.
// An explicit window.XN_API value still takes precedence.
const stagingMatch = location.hostname.match(/^delivery-quote-frontend-(.+)\.onrender\.com$/);
window.XN_API ||= ['localhost', '127.0.0.1'].includes(location.hostname)
  ? 'http://127.0.0.1:10000'
  : ['xpeditenow.com', 'www.xpeditenow.com', 'quote.xpeditenow.com', 'delivery-quote-frontend.onrender.com'].includes(location.hostname)
    ? 'https://delivery-quote-backend.onrender.com'
    : stagingMatch
      ? `https://delivery-quote-backend-${stagingMatch[1]}.onrender.com`
      : location.origin;
