#include "wheel_reward.h"

#include <memory>
#include <openssl/evp.h>

#include "cryptonote_basic/cryptonote_format_utils.h"
#include "cryptonote_basic/tx_extra.h"

namespace cryptonote
{
  namespace
  {
    constexpr char prefix[] = "bicycle-wheel-v1:";
    constexpr unsigned char testnet_key[] = {
      0x8e, 0xb3, 0x26, 0xbd, 0xad, 0xc2, 0x5f, 0xd0, 0xc8, 0xba, 0x60, 0x91, 0x97, 0x18, 0xf1, 0x15,
      0x83, 0xd3, 0xc8, 0x30, 0x51, 0x19, 0x79, 0x54, 0x79, 0x3b, 0x12, 0x01, 0x57, 0x5a, 0x92, 0xcb,
    };
    constexpr unsigned char mainnet_key[] = {
      0x68, 0x08, 0x2f, 0xf0, 0x77, 0x09, 0x30, 0xed, 0x7b, 0x1f, 0x32, 0xfc, 0x42, 0x45, 0x1f, 0x56,
      0x6e, 0x0f, 0x2c, 0xf5, 0xd1, 0xf5, 0x04, 0xde, 0x27, 0xa9, 0x59, 0x34, 0x61, 0xe9, 0xf4, 0x5c,
    };
    constexpr size_t prefix_size = sizeof(prefix) - 1;
    constexpr size_t signature_size = 64;
    constexpr size_t window_size = 2 * sizeof(uint64_t);
    constexpr size_t address_offset = prefix_size + window_size;

    uint64_t little_endian_time(const char* bytes)
    {
      uint64_t value = 0;
      for (size_t i = 0; i < sizeof(value); ++i)
        value |= uint64_t(static_cast<uint8_t>(bytes[i])) << (8 * i);
      return value;
    }
  }

  bool wheel_rewards_active(network_type network, uint64_t height)
  {
    return (network == MAINNET || network == TESTNET) && height >= 1;
  }

  bool check_wheel_certificate(const std::string& certificate, network_type network,
    uint64_t height, uint64_t timestamp, const crypto::hash& genesis, const crypto::hash& parent, account_public_address& recipient)
  {
    if (!wheel_rewards_active(network, height) || certificate.size() <= address_offset + signature_size ||
        certificate.size() > TX_EXTRA_NONCE_MAX_COUNT || certificate.compare(0, prefix_size, prefix) != 0)
      return false;

    const auto issued = little_endian_time(certificate.data() + prefix_size);
    const auto expires = little_endian_time(certificate.data() + prefix_size + sizeof(issued));
    if (timestamp < issued || timestamp > expires || expires - issued > 90)
      return false;

    const std::string address = certificate.substr(address_offset, certificate.size() - address_offset - signature_size);
    address_parse_info parsed{};
    if (!get_account_address_from_str(parsed, network, address) || parsed.has_payment_id || parsed.is_subaddress ||
        get_account_address_as_str(network, false, parsed.address) != address)
      return false;

    // The coordinator signs the same network-bound message.
    constexpr char domain[] = "bicycle-wheel-certificate-v1";
    std::string message(domain, sizeof(domain));
    message.append(reinterpret_cast<const char*>(&genesis), sizeof(genesis));
    message.append(reinterpret_cast<const char*>(&parent), sizeof(parent));
    uint8_t height_bytes[sizeof(height)];
    for (size_t byte = 0; byte < sizeof(height); ++byte)
      height_bytes[byte] = static_cast<uint8_t>(height >> (8 * byte));
    message.append(reinterpret_cast<const char*>(height_bytes), sizeof(height_bytes));
    message.append(certificate, prefix_size, window_size);
    message += address;

    const auto& authority = network == MAINNET ? mainnet_key : testnet_key;
    const std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)> key(
      EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, nullptr, authority, sizeof(authority)), EVP_PKEY_free);
    const std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)> context(EVP_MD_CTX_new(), EVP_MD_CTX_free);
    const auto* detached = reinterpret_cast<const unsigned char*>(certificate.data() + address_offset + address.size());
    if (!key || !context || EVP_DigestVerifyInit(context.get(), nullptr, nullptr, nullptr, key.get()) != 1 ||
        EVP_DigestVerify(context.get(), detached, signature_size,
          reinterpret_cast<const unsigned char*>(message.data()), message.size()) != 1)
      return false;

    recipient = parsed.address;
    return true;
  }

  bool read_wheel_certificate(const transaction& coinbase, network_type network,
    uint64_t height, uint64_t timestamp, const crypto::hash& genesis, const crypto::hash& parent, wheel_coinbase& wheel)
  {
    std::vector<tx_extra_field> fields;
    if (!parse_tx_extra(coinbase.extra, fields))
      return false;
    for (const auto& field : fields)
    {
      const auto* nonce = boost::get<tx_extra_nonce>(&field);
      if (!nonce || nonce->nonce.compare(0, prefix_size, prefix) != 0)
        continue;
      account_public_address recipient{};
      if (wheel.recipient || !check_wheel_certificate(nonce->nonce, network, height, timestamp, genesis, parent, recipient))
        return false;
      wheel.certificate = nonce->nonce;
      wheel.recipient = recipient;
    }
    return true;
  }
}
