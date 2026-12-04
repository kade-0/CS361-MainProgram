// token bucket: allows `burst` at once, refilling at `perSecond`

function bucket(perSecond, burst) {
  let tokens = burst;
  let last = Date.now();
  return {
    take() {
      const now = Date.now();
      tokens = Math.min(burst, tokens + (now - last) / 1000 * perSecond);
      last = now;
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    }
  };
}

module.exports = { bucket };
