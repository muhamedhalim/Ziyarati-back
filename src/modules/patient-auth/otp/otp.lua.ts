/**
 * Atomic OTP verification (one Valkey round trip, so two concurrent verifications of one challenge
 * can never both succeed).
 *
 * KEYS[1]  challenge hash  { ph: phone digest, pe: encrypted phone, p: purpose, h: code HMAC, a: attempts }
 * ARGV[1]  candidate HMAC (hex) computed by the caller from the submitted code
 * ARGV[2]  maximum attempts
 * ARGV[3]  expected purpose
 *
 * Returns {1, pe, ph} on success (the challenge is deleted: single use), otherwise {0, reason}
 * with reason INVALID (unknown / expired / wrong purpose / wrong code) or LOCKED (attempts used up).
 * The comparison walks the full stored value whatever the input.
 */
export const OTP_VERIFY_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {0, 'INVALID'} end
local h = redis.call('HGET', KEYS[1], 'h') or ''
local p = redis.call('HGET', KEYS[1], 'p') or ''
local a = tonumber(redis.call('HGET', KEYS[1], 'a') or '0')
local max = tonumber(ARGV[2])
if a >= max then return {0, 'LOCKED'} end
if p ~= ARGV[3] then return {0, 'INVALID'} end
local cand = ARGV[1]
local diff = 0
if #cand ~= #h then diff = 1 end
for i = 1, #h do
  if string.byte(h, i) ~= (string.byte(cand, i) or -1) then diff = 1 end
end
if diff == 0 and #h > 0 then
  local pe = redis.call('HGET', KEYS[1], 'pe')
  local ph = redis.call('HGET', KEYS[1], 'ph')
  redis.call('DEL', KEYS[1])
  return {1, pe, ph}
end
a = redis.call('HINCRBY', KEYS[1], 'a', 1)
if a >= max then return {0, 'LOCKED'} end
return {0, 'INVALID'}
`;
