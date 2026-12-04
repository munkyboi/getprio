const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 32;

function assertValidPassword(password) {
  const value = String(password || "");
  const valid = value.length >= MIN_PASSWORD_LENGTH
    && value.length <= MAX_PASSWORD_LENGTH
    && /[^A-Za-z0-9]/.test(value)
    && (value.match(/[0-9]/g) || []).length >= 2
    && /[A-Z]/.test(value);
  if (!valid) {
    const error = new Error("Use a password with 1 special character, 2 numbers, 1 uppercase letter, and 8-32 characters.");
    error.statusCode = 400;
    error.code = "PASSWORD_INVALID";
    throw error;
  }
}

module.exports = { MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH, assertValidPassword };
