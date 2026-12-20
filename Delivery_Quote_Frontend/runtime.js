// Staging builds can set window.XN_API before loading this script.
// A preview on an unknown hostname defaults to its own origin.
window.XN_API ||= ['localhost','127.0.0.1'].includes(location.hostname)
  ? 'http://127.0.0.1:10000'
  : ['xpeditenow.com','www.xpeditenow.com','delivery-quote-frontend.onrender.com'].includes(location.hostname)
    ? 'https://delivery-quote-backend.onrender.com'
    : location.origin;
