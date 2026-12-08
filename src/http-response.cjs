async function discardBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // The request may have been aborted while the response was being closed.
  }
}

module.exports = { discardBody };
