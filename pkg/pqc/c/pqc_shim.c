#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include <openssl/bio.h>
#include <openssl/core_names.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/rand.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>

static const uint8_t BB_EMPTY_BYTE = 0;

static const uint8_t *non_null_read(const uint8_t *p, size_t len) {
    if (len == 0 && p == NULL) {
        return &BB_EMPTY_BYTE;
    }
    return p;
}

static const char *mlkem_alg_name(int level) {
    if (level == 768) {
        return "ML-KEM-768";
    }
    if (level == 1024) {
        return "ML-KEM-1024";
    }
    return NULL;
}

static const char *mldsa_alg_name(int level) {
    if (level == 65) {
        return "ML-DSA-65";
    }
    if (level == 87) {
        return "ML-DSA-87";
    }
    return NULL;
}

static int export_pkey_spki_pkcs8(
    const EVP_PKEY *pkey,
    uint8_t *pk,
    size_t pk_cap,
    size_t *pk_len,
    uint8_t *sk,
    size_t sk_cap,
    size_t *sk_len
) {
    if (!pkey || !pk || !pk_len || !sk || !sk_len) {
        return -1;
    }

    int pub_der_len = i2d_PUBKEY(pkey, NULL);
    if (pub_der_len <= 0 || (size_t)pub_der_len > pk_cap) {
        return -3;
    }
    unsigned char *pub_p = pk;
    if (i2d_PUBKEY(pkey, &pub_p) != pub_der_len) {
        return -1;
    }

    PKCS8_PRIV_KEY_INFO *p8 = EVP_PKEY2PKCS8(pkey);
    if (!p8) {
        return -1;
    }

    unsigned char *tmp_sk = NULL;
    int sk_der_len = i2d_PKCS8_PRIV_KEY_INFO(p8, &tmp_sk);
    PKCS8_PRIV_KEY_INFO_free(p8);
    if (sk_der_len <= 0 || !tmp_sk) {
        return -1;
    }

    if ((size_t)sk_der_len > sk_cap) {
        OPENSSL_cleanse(tmp_sk, (size_t)sk_der_len);
        OPENSSL_free(tmp_sk);
        return -3;
    }

    memcpy(sk, tmp_sk, (size_t)sk_der_len);
    OPENSSL_cleanse(tmp_sk, (size_t)sk_der_len);
    OPENSSL_free(tmp_sk);

    *pk_len = (size_t)pub_der_len;
    *sk_len = (size_t)sk_der_len;
    return 0;
}

static EVP_PKEY *import_spki_checked(const uint8_t *pk, size_t pk_len, const char *expected_alg) {
    if (!pk || pk_len == 0 || pk_len > (size_t)LONG_MAX) {
        return NULL;
    }
    const unsigned char *p = pk;
    EVP_PKEY *pkey = d2i_PUBKEY(NULL, &p, (long)pk_len);
    if (!pkey) {
        return NULL;
    }
    if (p != pk + pk_len || !EVP_PKEY_is_a(pkey, expected_alg)) {
        EVP_PKEY_free(pkey);
        return NULL;
    }
    return pkey;
}

static EVP_PKEY *import_pkcs8_checked(const uint8_t *sk, size_t sk_len, const char *expected_alg) {
    if (!sk || sk_len == 0 || sk_len > (size_t)LONG_MAX) {
        return NULL;
    }
    const unsigned char *p = sk;
    PKCS8_PRIV_KEY_INFO *p8 = d2i_PKCS8_PRIV_KEY_INFO(NULL, &p, (long)sk_len);
    if (!p8) {
        return NULL;
    }
    if (p != sk + sk_len) {
        PKCS8_PRIV_KEY_INFO_free(p8);
        return NULL;
    }
    EVP_PKEY *pkey = EVP_PKCS82PKEY(p8);
    PKCS8_PRIV_KEY_INFO_free(p8);
    if (!pkey) {
        return NULL;
    }
    if (!EVP_PKEY_is_a(pkey, expected_alg)) {
        EVP_PKEY_free(pkey);
        return NULL;
    }
    return pkey;
}

int bb_pqc_mlkem_keygen(
    int level,
    uint8_t *pk,
    size_t pk_cap,
    size_t *pk_len,
    uint8_t *sk,
    size_t sk_cap,
    size_t *sk_len
) {
    const char *alg = mlkem_alg_name(level);
    if (!alg) {
        return -2;
    }
    EVP_PKEY *pkey = EVP_PKEY_Q_keygen(NULL, NULL, alg);
    if (!pkey) {
        return -1;
    }
    int rc = export_pkey_spki_pkcs8(pkey, pk, pk_cap, pk_len, sk, sk_cap, sk_len);
    EVP_PKEY_free(pkey);
    return rc;
}

int bb_pqc_mlkem_encaps(
    int level,
    const uint8_t *pk,
    size_t pk_len,
    uint8_t *ct,
    size_t ct_cap,
    size_t *ct_len,
    uint8_t *ss,
    size_t ss_cap,
    size_t *ss_len
) {
    const char *alg = mlkem_alg_name(level);
    if (!alg) {
        return -2;
    }
    if (!ct || !ct_len || !ss || !ss_len) {
        return -1;
    }

    EVP_PKEY *pkey = import_spki_checked(pk, pk_len, alg);
    if (!pkey) {
        return -4;
    }

    EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_from_pkey(NULL, pkey, NULL);
    EVP_PKEY_free(pkey);
    if (!ctx) {
        return -1;
    }

    int rc = -1;
    size_t need_ct = 0;
    size_t need_ss = 0;
    if (EVP_PKEY_encapsulate_init(ctx, NULL) <= 0) {
        goto done;
    }
    if (EVP_PKEY_encapsulate(ctx, NULL, &need_ct, NULL, &need_ss) <= 0) {
        goto done;
    }
    if (need_ct > ct_cap || need_ss > ss_cap) {
        rc = -3;
        goto done;
    }
    if (EVP_PKEY_encapsulate(ctx, ct, &need_ct, ss, &need_ss) <= 0) {
        OPENSSL_cleanse(ss, ss_cap);
        goto done;
    }

    *ct_len = need_ct;
    *ss_len = need_ss;
    rc = 0;

done:
    EVP_PKEY_CTX_free(ctx);
    return rc;
}

int bb_pqc_mlkem_decaps(
    int level,
    const uint8_t *sk,
    size_t sk_len,
    const uint8_t *ct,
    size_t ct_len,
    uint8_t *ss,
    size_t ss_cap,
    size_t *ss_len
) {
    const char *alg = mlkem_alg_name(level);
    if (!alg) {
        return -2;
    }
    if (!ct || ct_len == 0 || !ss || !ss_len) {
        return -1;
    }

    EVP_PKEY *pkey = import_pkcs8_checked(sk, sk_len, alg);
    if (!pkey) {
        return -4;
    }

    EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_from_pkey(NULL, pkey, NULL);
    EVP_PKEY_free(pkey);
    if (!ctx) {
        return -1;
    }

    int rc = -1;
    size_t need_ss = 0;
    if (EVP_PKEY_decapsulate_init(ctx, NULL) <= 0) {
        goto done;
    }
    if (EVP_PKEY_decapsulate(ctx, NULL, &need_ss, ct, ct_len) <= 0) {
        goto done;
    }
    if (need_ss > ss_cap) {
        rc = -3;
        goto done;
    }
    if (EVP_PKEY_decapsulate(ctx, ss, &need_ss, ct, ct_len) <= 0) {
        OPENSSL_cleanse(ss, ss_cap);
        goto done;
    }

    *ss_len = need_ss;
    rc = 0;

done:
    EVP_PKEY_CTX_free(ctx);
    return rc;
}

int bb_pqc_aead_seal(
    const uint8_t *key,
    size_t key_len,
    const uint8_t *nonce,
    size_t nonce_len,
    const uint8_t *aad,
    size_t aad_len,
    const uint8_t *plain,
    size_t plain_len,
    uint8_t *out,
    size_t out_cap,
    size_t *out_len
) {
    if (!key || key_len != 32 || !nonce || nonce_len != 12 || !out || !out_len) {
        return -1;
    }
    if (aad_len > (size_t)INT_MAX || plain_len > (size_t)INT_MAX - 16) {
        return -1;
    }
    if (out_cap < plain_len + 16) {
        return -3;
    }

    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    if (!ctx) {
        return -1;
    }

    int rc = -1;
    int len = 0;
    int total = 0;

    if (EVP_EncryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) != 1) {
        goto done;
    }
    if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, 12, NULL) != 1) {
        goto done;
    }
    if (EVP_EncryptInit_ex(ctx, NULL, NULL, key, nonce) != 1) {
        goto done;
    }
    if (aad_len > 0) {
        const uint8_t *aad_p = non_null_read(aad, aad_len);
        if (!aad_p || EVP_EncryptUpdate(ctx, NULL, &len, aad_p, (int)aad_len) != 1) {
            goto done;
        }
    }
    if (plain_len > 0) {
        const uint8_t *plain_p = non_null_read(plain, plain_len);
        if (!plain_p || EVP_EncryptUpdate(ctx, out, &len, plain_p, (int)plain_len) != 1) {
            goto done;
        }
        total += len;
    }
    if (EVP_EncryptFinal_ex(ctx, out + total, &len) != 1) {
        goto done;
    }
    total += len;
    if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, 16, out + total) != 1) {
        goto done;
    }

    *out_len = (size_t)total + 16;
    rc = 0;

done:
    if (rc != 0) {
        OPENSSL_cleanse(out, out_cap);
    }
    EVP_CIPHER_CTX_free(ctx);
    return rc;
}

int bb_pqc_aead_open(
    const uint8_t *key,
    size_t key_len,
    const uint8_t *nonce,
    size_t nonce_len,
    const uint8_t *aad,
    size_t aad_len,
    const uint8_t *sealed,
    size_t sealed_len,
    uint8_t *plain,
    size_t plain_cap,
    size_t *plain_len
) {
    if (!key || key_len != 32 || !nonce || nonce_len != 12 || !sealed || !plain_len) {
        return -1;
    }
    if (sealed_len < 16 || aad_len > (size_t)INT_MAX) {
        return -1;
    }
    size_t ct_len = sealed_len - 16;
    if (ct_len > (size_t)INT_MAX) {
        return -1;
    }
    if (ct_len > plain_cap || (ct_len > 0 && !plain)) {
        return -3;
    }

    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    if (!ctx) {
        return -1;
    }

    int rc = -1;
    int len = 0;
    int total = 0;
    uint8_t tag[16];
    uint8_t dummy_out = 0;
    uint8_t *out_p = plain ? plain : &dummy_out;

    memcpy(tag, sealed + ct_len, 16);

    if (EVP_DecryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) != 1) {
        goto done;
    }
    if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, 12, NULL) != 1) {
        goto done;
    }
    if (EVP_DecryptInit_ex(ctx, NULL, NULL, key, nonce) != 1) {
        goto done;
    }
    if (aad_len > 0) {
        const uint8_t *aad_p = non_null_read(aad, aad_len);
        if (!aad_p || EVP_DecryptUpdate(ctx, NULL, &len, aad_p, (int)aad_len) != 1) {
            goto done;
        }
    }
    if (ct_len > 0) {
        if (EVP_DecryptUpdate(ctx, out_p, &len, sealed, (int)ct_len) != 1) {
            goto done;
        }
        total += len;
    }
    if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, 16, tag) != 1) {
        goto done;
    }
    if (EVP_DecryptFinal_ex(ctx, out_p + total, &len) <= 0) {
        goto done;
    }
    total += len;

    *plain_len = (size_t)total;
    rc = 0;

done:
    OPENSSL_cleanse(tag, sizeof(tag));
    if (rc != 0 && plain && plain_cap > 0) {
        OPENSSL_cleanse(plain, plain_cap);
    }
    EVP_CIPHER_CTX_free(ctx);
    return rc;
}

int bb_pqc_mldsa_keygen(
    int level,
    uint8_t *pk,
    size_t pk_cap,
    size_t *pk_len,
    uint8_t *sk,
    size_t sk_cap,
    size_t *sk_len
) {
    const char *alg = mldsa_alg_name(level);
    if (!alg) {
        return -2;
    }
    EVP_PKEY *pkey = EVP_PKEY_Q_keygen(NULL, NULL, alg);
    if (!pkey) {
        return -1;
    }
    int rc = export_pkey_spki_pkcs8(pkey, pk, pk_cap, pk_len, sk, sk_cap, sk_len);
    EVP_PKEY_free(pkey);
    return rc;
}

int bb_pqc_mldsa_sign(
    int level,
    const uint8_t *sk,
    size_t sk_len,
    const uint8_t *msg,
    size_t msg_len,
    uint8_t *sig,
    size_t sig_cap,
    size_t *sig_len
) {
    const char *alg = mldsa_alg_name(level);
    if (!alg) {
        return -2;
    }
    if (!sig || !sig_len) {
        return -1;
    }
    const uint8_t *msg_p = non_null_read(msg, msg_len);
    if (!msg_p) {
        return -1;
    }

    EVP_PKEY *pkey = import_pkcs8_checked(sk, sk_len, alg);
    if (!pkey) {
        return -4;
    }

    EVP_MD_CTX *md_ctx = EVP_MD_CTX_new();
    if (!md_ctx) {
        EVP_PKEY_free(pkey);
        return -1;
    }

    int rc = -1;
    size_t need_sig = 0;
    if (EVP_DigestSignInit_ex(md_ctx, NULL, NULL, NULL, NULL, pkey, NULL) != 1) {
        goto done;
    }
    if (EVP_DigestSign(md_ctx, NULL, &need_sig, msg_p, msg_len) != 1) {
        goto done;
    }
    if (need_sig > sig_cap) {
        rc = -3;
        goto done;
    }
    if (EVP_DigestSign(md_ctx, sig, &need_sig, msg_p, msg_len) != 1) {
        goto done;
    }

    *sig_len = need_sig;
    rc = 0;

done:
    EVP_MD_CTX_free(md_ctx);
    EVP_PKEY_free(pkey);
    return rc;
}

int bb_pqc_mldsa_verify(
    int level,
    const uint8_t *pk,
    size_t pk_len,
    const uint8_t *msg,
    size_t msg_len,
    const uint8_t *sig,
    size_t sig_len
) {
    const char *alg = mldsa_alg_name(level);
    if (!alg) {
        return -2;
    }
    if (!sig || sig_len == 0) {
        return 0;
    }
    const uint8_t *msg_p = non_null_read(msg, msg_len);
    if (!msg_p) {
        return -1;
    }

    EVP_PKEY *pkey = import_spki_checked(pk, pk_len, alg);
    if (!pkey) {
        return -4;
    }

    EVP_MD_CTX *md_ctx = EVP_MD_CTX_new();
    if (!md_ctx) {
        EVP_PKEY_free(pkey);
        return -1;
    }

    int rc = -1;
    if (EVP_DigestVerifyInit_ex(md_ctx, NULL, NULL, NULL, NULL, pkey, NULL) != 1) {
        goto done;
    }
    int v = EVP_DigestVerify(md_ctx, sig, sig_len, msg_p, msg_len);
    rc = (v == 1) ? 1 : 0;

done:
    EVP_MD_CTX_free(md_ctx);
    EVP_PKEY_free(pkey);
    return rc;
}

int bb_pqc_random_bytes(uint8_t *out, size_t len) {
    if (len == 0) {
        return 0;
    }
    if (!out || len > (size_t)INT_MAX) {
        return -1;
    }
    return RAND_bytes(out, (int)len) == 1 ? 0 : -1;
}

int bb_pqc_tls_verify_groups(const uint8_t *groups, size_t groups_len) {
    if (!groups || groups_len == 0 || groups_len >= 1024) {
        return 0;
    }
    char buf[1024];
    for (size_t i = 0; i < groups_len; i++) {
        if (groups[i] == 0) {
            return 0;
        }
        buf[i] = (char)groups[i];
    }
    buf[groups_len] = '\0';

    SSL_CTX *ctx = SSL_CTX_new(TLS_method());
    if (!ctx) {
        return 0;
    }
    int ok = 0;
    if (SSL_CTX_set_min_proto_version(ctx, TLS1_3_VERSION) == 1 &&
        SSL_CTX_set1_groups_list(ctx, buf) == 1) {
        ok = 1;
    }
    SSL_CTX_free(ctx);
    return ok;
}

static size_t encode_der_uint32b(const uint8_t src[32], uint8_t *dst) {
    size_t start = 0;
    while (start < 31 && src[start] == 0) {
        start++;
    }
    size_t body_len = 32 - start;
    int pad = (src[start] & 0x80) != 0 ? 1 : 0;
    dst[0] = 0x02;
    dst[1] = (uint8_t)(body_len + (size_t)pad);
    size_t pos = 2;
    if (pad) {
        dst[pos++] = 0x00;
    }
    memcpy(dst + pos, src + start, body_len);
    return pos + body_len;
}

static int es256_raw_to_der(const uint8_t *raw, size_t raw_len, uint8_t der[72], size_t *der_len) {
    if (!raw || raw_len != 64 || !der_len) {
        return 0;
    }
    int r_zero = 1;
    int s_zero = 1;
    for (size_t i = 0; i < 32; i++) {
        if (raw[i] != 0) r_zero = 0;
        if (raw[32 + i] != 0) s_zero = 0;
    }
    if (r_zero || s_zero) {
        return 0;
    }
    uint8_t tmp[70];
    size_t r_len = encode_der_uint32b(raw, tmp);
    size_t s_len = encode_der_uint32b(raw + 32, tmp + r_len);
    size_t seq_len = r_len + s_len;
    der[0] = 0x30;
    der[1] = (uint8_t)seq_len;
    memcpy(der + 2, tmp, seq_len);
    *der_len = 2 + seq_len;
    return 1;
}

int bb_pqc_verify_jws_pem(
    int alg_id,
    const uint8_t *pem,
    size_t pem_len,
    const uint8_t *msg,
    size_t msg_len,
    const uint8_t *sig,
    size_t sig_len
) {
    if (!pem || pem_len == 0 || pem_len > (size_t)INT_MAX) {
        return -4;
    }
    if (!sig || sig_len == 0) {
        return 0;
    }
    const uint8_t *msg_p = non_null_read(msg, msg_len);
    if (!msg_p) {
        return -1;
    }

    BIO *bio = BIO_new_mem_buf(pem, (int)pem_len);
    if (!bio) {
        return -1;
    }
    EVP_PKEY *pkey = PEM_read_bio_PUBKEY(bio, NULL, NULL, NULL);
    BIO_free(bio);
    if (!pkey) {
        return -4;
    }

    const char *md_name = NULL;
    uint8_t der_buf[72];
    const uint8_t *verify_sig = sig;
    size_t verify_sig_len = sig_len;

    if (alg_id == 1) {
        if (!EVP_PKEY_is_a(pkey, "RSA")) {
            EVP_PKEY_free(pkey);
            return -4;
        }
        md_name = "SHA256";
    } else if (alg_id == 2) {
        char group_name[64];
        size_t group_len = 0;
        if (!EVP_PKEY_is_a(pkey, "EC") ||
            EVP_PKEY_get_utf8_string_param(
                pkey,
                OSSL_PKEY_PARAM_GROUP_NAME,
                group_name,
                sizeof(group_name),
                &group_len
            ) != 1 ||
            (strcmp(group_name, "prime256v1") != 0 && strcmp(group_name, "P-256") != 0)) {
            EVP_PKEY_free(pkey);
            return -4;
        }
        size_t der_len = 0;
        if (!es256_raw_to_der(sig, sig_len, der_buf, &der_len)) {
            EVP_PKEY_free(pkey);
            return 0;
        }
        verify_sig = der_buf;
        verify_sig_len = der_len;
        md_name = "SHA256";
    } else if (alg_id == 3) {
        if (!EVP_PKEY_is_a(pkey, "ED25519")) {
            EVP_PKEY_free(pkey);
            return -4;
        }
    } else if (alg_id == 4) {
        if (!EVP_PKEY_is_a(pkey, "ML-DSA-65")) {
            EVP_PKEY_free(pkey);
            return -4;
        }
    } else if (alg_id == 5) {
        if (!EVP_PKEY_is_a(pkey, "ML-DSA-87")) {
            EVP_PKEY_free(pkey);
            return -4;
        }
    } else {
        EVP_PKEY_free(pkey);
        return -2;
    }

    EVP_MD_CTX *md_ctx = EVP_MD_CTX_new();
    if (!md_ctx) {
        EVP_PKEY_free(pkey);
        return -1;
    }

    int rc = -1;
    if (EVP_DigestVerifyInit_ex(md_ctx, NULL, md_name, NULL, NULL, pkey, NULL) != 1) {
        goto done;
    }
    int v = EVP_DigestVerify(md_ctx, verify_sig, verify_sig_len, msg_p, msg_len);
    rc = (v == 1) ? 1 : 0;

done:
    EVP_MD_CTX_free(md_ctx);
    EVP_PKEY_free(pkey);
    return rc;
}
