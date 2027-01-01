const fs = require("fs");
const path = require("path");

const TOKEN_PATH = path.join(__dirname, "data", "ytm-token.json");

function loadToken() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8")).token || null;
  } catch {
    return null;
  }
}

function saveToken(token) {
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  fs.writeFileSync(TOKEN_PATH, JSON.stringify({ token }, null, 2));
}

module.exports = { loadToken, saveToken };
