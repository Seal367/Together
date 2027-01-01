package cn.wgylove.together

import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

data class UserFix(
    val lat: Double,
    val lng: Double,
    val accuracy: Int?,
    val address: String,
    val ts: Long,
)

data class PartnerInfo(
    val name: String,
    val sharing: Boolean,
    val online: Boolean,
    val lastSeenAt: Long?,
    val updatedAt: Long?,
    val location: UserFix?,
    // 0.2.0 行程推测：对方是否在分析我（analysisOn）/ 是否允许被分析（analysisAllow）
    val analysisOn: Boolean = false,
    val analysisAllow: Boolean = false,
)

data class CoupleInfo(val code: String, val pending: Boolean)

data class MyInfo(
    val name: String,
    val sharing: Boolean,
    val location: UserFix?,
    val analysisOn: Boolean = false,
    val analysisAllow: Boolean = false,
    val phoneMasked: String? = null,
)

/** 服务端行程推断结果（inference.available=false 时 text 为原因说明；推断仅供参考）。 */
data class PartnerInference(
    val available: Boolean,
    val reason: String,
    val text: String,
    val mode: String,
    val speedKmh: Double?,
    val hint: String,
)

/**
 * /state 的解析结果。0.3.0：账号已登录但未配对时服务端返回 `{paired:false, couple:null, partner:null, ...}`；
 * 此时 couple 为 null、paired=false（App 进入配对页，不崩）。
 */
data class TogetherState(
    val me: MyInfo,
    val couple: CoupleInfo?,
    val partner: PartnerInfo?,
    val serverTime: Long,
    val inference: PartnerInference? = null,
    val paired: Boolean = couple != null,
)

// ── 0.3.0 账号 / 验证码 ──

/** /auth/send-code 返回；devCode 仅 test 模式有值（生产无此字段 → null，不展示）。 */
data class SendCodeResult(val ttlSec: Int, val devCode: String?)

/** /auth/verify 返回；boundLegacy=旧 token 绑定成功；paired=登录后是否已有配对。 */
data class VerifyResult(
    val accountToken: String,
    val accountId: String,
    val isNew: Boolean,
    val boundLegacy: Boolean,
    val paired: Boolean,
)

/** /auth/me 返回。 */
data class MeInfo(
    val accountId: String,
    val phoneMasked: String,
    val paired: Boolean,
    val createdAt: Long? = null,
    val lastLoginAt: Long? = null,
)

// ── 配对（0.3.0 起不再返回 memberToken：账号 token 直接用于后续请求） ──

data class PairCreated(val code: String, val role: String, val joined: Boolean)
data class PairJoined(val code: String, val partnerName: String, val role: String)

/** 服务端返回的业务错误（message 已是人话；code 供分支用）。 */
class ApiError(
    val code: String,
    override val message: String,
    val status: Int,
    val retryAfterSec: Int? = null,
) : Exception(message)

/** 在一起后端 API（HTTPS；路径 /together/api/...）。方法均为 suspend 且切到 IO 线程。 */
object Api {
    private const val BASE = BuildConfig.API_BASE
    private const val CONNECT_TIMEOUT = 10_000
    private const val READ_TIMEOUT = 15_000
    private const val TAG = "TogetherApi"

    private fun request(method: String, path: String, token: String? = null, body: JSONObject? = null): JSONObject {
        val conn = (URL(BASE + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = CONNECT_TIMEOUT
            readTimeout = READ_TIMEOUT
            useCaches = false
            instanceFollowRedirects = false
            setRequestProperty("Accept", "application/json")
            if (!token.isNullOrBlank()) setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        try {
            if (body != null) {
                conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            val json = try { JSONObject(text) } catch (_: Exception) { JSONObject() }
            if (status !in 200..299) {
                val code = json.optString("error", "http_$status")
                val retry = if (json.has("retryAfterSec")) json.optInt("retryAfterSec", 0).takeIf { it > 0 } else null
                val serverMsg = json.optString("message", "")
                Log.w(TAG, "$method $path -> HTTP $status code=$code")
                throw ApiError(code, humanError(code, status, path, retry, serverMsg), status, retry)
            }
            return json
        } finally {
            conn.disconnect()
        }
    }

    /**
     * 错误码 → 人话（不把技术码/英文抛给用户）。
     * 0.3.0 契约错误码：bad_phone / bad_code / too_many_requests(+retryAfterSec) / sms_failed /
     * invalid_code / code_used / already_paired / not_paired；未知码回退到服务端 message（若已是中文）。
     */
    private fun humanError(code: String, status: Int, path: String, retry: Int?, serverMsg: String): String {
        val p = path.substringBefore('?')
        val isSend = p.endsWith("/auth/send-code")
        val isVerify = p.endsWith("/auth/verify")
        val sendTooOften = if (retry != null) "发送太频繁了，${retry} 秒后再试。" else "发送太频繁了，过一会儿再试。"
        val serverFallback = when {
            isSend -> "验证码发送失败，请稍后再试。"
            isVerify -> "登录没成功，请稍后再试。"
            else -> "出了点小问题，请稍后再试。"
        }
        val tooOften = when {
            isSend -> sendTooOften
            isVerify -> "试得太频繁了，过一会儿再试。"
            else -> "操作太频繁了，过一会儿再试。"
        }
        return when (code) {
            "bad_phone" -> "手机号不对，检查一下是不是 11 位。"
            "bad_code" -> "验证码不对或过期了，重新获取一个吧。"
            "too_many_requests" -> tooOften
            "sms_failed" -> "验证码发送失败，请稍后再试。"
            "invalid_code" -> "配对码不对，检查一下再试。"
            "code_used" -> "这个配对码已经用过了，让对方重新生成一个。"
            "already_paired" -> "你们已经配对过了。"
            "not_paired" -> "还没配对，先和 TA 配对再试。"
            "bad_response" -> "登录没成功，请稍后再试。"
            "unauthorized", "bad_token", "session_expired" -> "登录已过期，重新登录一下。"
            "forbidden" -> "没有权限做这个操作。"
            "not_found" -> "没找到，可能已经失效了。"
            "rate_limited" -> tooOften
            "internal", "server_error" -> serverFallback
            else -> when {
                status == 401 -> "登录已过期，重新登录一下。"
                status == 429 -> tooOften
                status >= 500 -> serverFallback
                // 服务端若给了人话 message（0.2.2 兼容），直接用；否则统一兜底，不暴露错误码
                serverMsg.isNotBlank() && serverMsg.any { it.code in 0x4E00..0x9FFF } -> serverMsg
                else -> "出了点小问题，请稍后再试。"
            }
        }
    }

    // ── 账号 / 验证码（0.3.0） ──

    suspend fun sendCode(phone: String): SendCodeResult = withContext(Dispatchers.IO) {
        val j = request("POST", "/auth/send-code", body = JSONObject().put("phone", phone))
        SendCodeResult(
            ttlSec = j.optInt("ttlSec", 300),
            devCode = j.optString("devCode", "").trim().takeIf { it.isNotEmpty() },
        )
    }

    suspend fun verifyCode(phone: String, code: String, legacyToken: String?, deviceId: String? = null): VerifyResult =
        withContext(Dispatchers.IO) {
            val b = JSONObject().put("phone", phone).put("code", code)
            if (!legacyToken.isNullOrBlank()) b.put("legacyToken", legacyToken)
            if (!deviceId.isNullOrBlank()) b.put("deviceId", deviceId)
            val j = request("POST", "/auth/verify", body = b)
            VerifyResult(
                accountToken = j.optString("accountToken", "").ifBlank { throw ApiError("bad_response", "登录没成功，请稍后再试", 500) },
                accountId = j.optString("accountId", ""),
                isNew = j.optBoolean("isNew", false),
                boundLegacy = j.optBoolean("boundLegacy", false),
                paired = j.optBoolean("paired", false),
            )
        }

    suspend fun me(token: String): MeInfo = withContext(Dispatchers.IO) {
        val j = request("GET", "/auth/me", token = token)
        MeInfo(
            accountId = j.optString("accountId", ""),
            phoneMasked = j.optString("phoneMasked", ""),
            paired = j.optBoolean("paired", false),
            createdAt = optLong(j, "createdAt"),
            lastLoginAt = optLong(j, "lastLoginAt"),
        )
    }

    suspend fun logout(token: String) {
        withContext(Dispatchers.IO) { request("POST", "/auth/logout", token = token) }
    }

    suspend fun deleteAccount(token: String) {
        withContext(Dispatchers.IO) { request("POST", "/auth/delete", token = token) }
    }

    // ── 配对（Bearer 账号 token） ──

    suspend fun createPair(token: String, deviceId: String, name: String): PairCreated = withContext(Dispatchers.IO) {
        val j = request(
            "POST", "/pair/create", token = token,
            body = JSONObject().put("deviceId", deviceId).put("name", name),
        )
        PairCreated(
            code = j.optString("coupleCode", ""),
            role = j.optString("role", "a"),
            joined = j.optBoolean("joined", false),
        )
    }

    suspend fun joinPair(token: String, code: String, deviceId: String, name: String): PairJoined = withContext(Dispatchers.IO) {
        val j = request(
            "POST", "/pair/join", token = token,
            body = JSONObject().put("code", code).put("deviceId", deviceId).put("name", name),
        )
        PairJoined(
            code = j.optString("coupleCode", code),
            partnerName = j.optString("partnerName", "TA").ifBlank { "TA" },
            role = j.optString("role", "b"),
        )
    }

    // ── 状态 / 位置 / 共享 / 行程推测 / 解除 ──

    suspend fun getState(token: String): TogetherState = withContext(Dispatchers.IO) {
        val j = request("GET", "/state", token = token)
        val meJ = j.optJSONObject("me")
        val me = if (meJ == null) {
            MyInfo(name = "", sharing = false, location = null)
        } else {
            MyInfo(
                name = meJ.optString("name", ""),
                sharing = meJ.optBoolean("sharing", false),
                location = locFrom(meJ.optJSONObject("location")),
                analysisOn = meJ.optBoolean("analysisOn", false),
                analysisAllow = meJ.optBoolean("analysisAllow", false),
                phoneMasked = meJ.optString("phoneMasked", "").takeIf { it.isNotBlank() },
            )
        }
        val cJ = j.optJSONObject("couple")
        val couple = if (cJ == null) null else CoupleInfo(
            code = cJ.optString("code", ""),
            pending = cJ.optBoolean("pending", false),
        )
        val pJ = j.optJSONObject("partner")
        val partner = if (pJ == null) null else PartnerInfo(
            name = pJ.optString("name", "TA"),
            sharing = pJ.optBoolean("sharing", false),
            online = pJ.optBoolean("online", false),
            lastSeenAt = optLong(pJ, "lastSeenAt"),
            updatedAt = optLong(pJ, "updatedAt"),
            location = locFrom(pJ.optJSONObject("location")),
            analysisOn = pJ.optBoolean("analysisOn", false),
            analysisAllow = pJ.optBoolean("analysisAllow", false),
        )
        val iJ = j.optJSONObject("inference")
        val inference = if (iJ == null) null else PartnerInference(
            available = iJ.optBoolean("available", false),
            reason = iJ.optString("reason", ""),
            text = iJ.optString("text", ""),
            mode = iJ.optString("mode", ""),
            speedKmh = if (iJ.isNull("speedKmh")) null else iJ.optDouble("speedKmh", 0.0),
            hint = iJ.optString("hint", ""),
        )
        // paired：服务端显式给就按它；没给则按 couple 是否存在（0.2.2 兼容）
        val paired = if (j.has("paired")) j.optBoolean("paired", couple != null) else couple != null
        TogetherState(
            me = me,
            couple = couple,
            partner = partner,
            serverTime = j.optLong("serverTime", System.currentTimeMillis()),
            inference = inference,
            paired = paired,
        )
    }

    /** 上报最新位置（不采集电量：产品用不到，最小化收集）。 */
    suspend fun postLocation(token: String, fix: UserFix) = withContext(Dispatchers.IO) {
        val b = JSONObject()
            .put("lat", fix.lat)
            .put("lng", fix.lng)
            .put("accuracy", fix.accuracy ?: 0)
            .put("address", fix.address)
        request("POST", "/location", token = token, body = b)
    }

    suspend fun setShare(token: String, on: Boolean) = withContext(Dispatchers.IO) {
        request("POST", "/share", token = token, body = JSONObject().put("sharing", on))
    }

    suspend fun unpair(token: String) = withContext(Dispatchers.IO) {
        request("POST", "/unpair", token = token)
    }

    /** 行程推测开关：on=分析 TA（查看方）；allow=允许 TA 分析我（被分析方）；默认都关。 */
    suspend fun setAnalysis(token: String, on: Boolean? = null, allow: Boolean? = null) = withContext(Dispatchers.IO) {
        val b = JSONObject()
        if (on != null) b.put("on", on)
        if (allow != null) b.put("allow", allow)
        request("POST", "/analysis", token = token, body = b)
    }

    private fun optLong(j: JSONObject, key: String): Long? = if (j.isNull(key)) null else j.optLong(key, 0L).takeIf { it > 0L }

    private fun locFrom(j: JSONObject?): UserFix? {
        if (j == null || j.isNull("lat") || j.isNull("lng")) return null
        return UserFix(
            lat = j.optDouble("lat", 0.0),
            lng = j.optDouble("lng", 0.0),
            accuracy = if (j.isNull("accuracy")) null else j.optInt("accuracy", 0),
            address = j.optString("address", ""),
            ts = j.optLong("ts", 0L),
        )
    }
}
