#include "pedders_reward.h"

#include <algorithm>

#include "cryptonote_basic/cryptonote_format_utils.h"
#include "cryptonote_basic/tx_extra.h"

namespace cryptonote
{
  namespace
  {
    struct activation
    {
      uint64_t height;
      const char* address;
    };

    // Consensus settings. Set a standard address and activation height together
    // in the release for each network. Zero leaves that network unarmed.
    constexpr activation testnet_activation{1, "R4aZf45hMWs4RZYUB5oajz2rhwbUkskeB8Zu3Jh7YuWGWd3EqZHVaPA2qwoSwzaXYz6sVe7iRRo93VYC4LjFJnJb18kZxy9uaW"};
    constexpr activation mainnet_activation{1, "V5785VRpg4RjZge1gxgx5MdXcm7K5yz9WfibbRusqg2qFPbLUbicdnTFmWvhSLog88HPX8YpDFoPhPPQKx7pN9Mj9v2ZhXRcrj"};
    bool make_payout_output(const coinbase_payout& payout, size_t index, uint64_t height,
      const crypto::hash& parent, const crypto::public_key& miner_tx_key, tx_out& out,
      crypto::public_key& reward_tx_key)
    {
      // Use a separate, publicly derivable transaction key for the reward
      // output. The recipient's spend key is still required to spend it.
      std::string seed = payout.type == coinbase_payout_type::pedders ?
        "Bicycle Pedders coinbase v1" : "Bicycle Wheel coinbase v1";
      uint8_t height_bytes[sizeof(height)];
      for (size_t byte = 0; byte < sizeof(height); ++byte)
        height_bytes[byte] = static_cast<uint8_t>(height >> (byte * 8));
      seed.append(reinterpret_cast<const char*>(height_bytes), sizeof(height_bytes));
      seed.append(reinterpret_cast<const char*>(&parent), sizeof(parent));
      seed.append(reinterpret_cast<const char*>(&miner_tx_key), sizeof(miner_tx_key));

      crypto::secret_key reward_key;
      crypto::hash_to_scalar(seed.data(), seed.size(), reward_key);
      crypto::key_derivation derivation;
      crypto::public_key output_key;
      if (!crypto::secret_key_to_public_key(reward_key, reward_tx_key) ||
          !crypto::generate_key_derivation(payout.recipient.m_view_public_key, reward_key, derivation) ||
          !crypto::derive_public_key(derivation, index, payout.recipient.m_spend_public_key, output_key))
        return false;

      crypto::view_tag tag;
      crypto::derive_view_tag(derivation, index, tag);
      set_tx_out(payout.amount, output_key, true, tag, out);
      return true;
    }
  }

  bool load_pedders_reward(network_type network, pedders_reward_config& config)
  {
    config = {};
    if (network != MAINNET && network != TESTNET)
      return true;

    const activation& settings = network == MAINNET ? mainnet_activation : testnet_activation;
    if (settings.height == 0)
      return *settings.address == '\0';

    address_parse_info parsed{};
    if (!get_account_address_from_str(parsed, network, settings.address) ||
        parsed.is_subaddress || parsed.has_payment_id ||
        get_account_address_as_str(network, false, parsed.address) != settings.address)
      return false;

    config = {settings.height, parsed.address};
    return true;
  }

  bool check_mainnet_pedders_genesis(const transaction& genesis_coinbase, const account_public_address& recipient)
  {
    std::vector<tx_extra_field> fields;
    tx_extra_nonce commitment, duplicate;
    if (!parse_tx_extra(genesis_coinbase.extra, fields) ||
        !find_tx_extra_field_by_type(fields, commitment) ||
        find_tx_extra_field_by_type(fields, duplicate, 1))
      return false;

    return commitment.nonce == "bicycle-mainnet-pedders-v1:" + get_account_address_as_str(MAINNET, false, recipient);
  }

  uint64_t pedders_reward_amount(uint64_t subsidy)
  {
    return subsidy / 20;
  }

  bool add_coinbase_payouts(transaction& tx, const std::vector<coinbase_payout>& payouts,
    uint64_t height, const crypto::hash& parent, const crypto::public_key& miner_tx_key)
  {
    if (tx.vout.size() != 1)
      return false;
    std::vector<crypto::public_key> keys{miner_tx_key};
    for (const auto& payout : payouts)
    {
      tx_out output;
      crypto::public_key key;
      if (!make_payout_output(payout, tx.vout.size(), height, parent, miner_tx_key, output, key))
        return false;
      tx.vout.push_back(output);
      keys.push_back(key);
    }
    return add_additional_tx_pub_keys_to_extra(tx.extra, keys);
  }

  bool check_pedders_output(const transaction& tx, const pedders_payout& payout,
    uint64_t height, uint64_t amount)
  {
    return check_coinbase_payouts(tx, {{payout.recipient, amount, coinbase_payout_type::pedders}}, height, payout.previous_block);
  }

  bool check_coinbase_payouts(const transaction& tx, const std::vector<coinbase_payout>& payouts,
    uint64_t height, const crypto::hash& parent)
  {
    if (tx.vout.size() != payouts.size() + 1)
      return false;

    std::vector<tx_extra_field> fields;
    tx_extra_pub_key miner_key, duplicate_key;
    tx_extra_additional_pub_keys additional, duplicate_additional;
    if (!parse_tx_extra(tx.extra, fields) ||
        !find_tx_extra_field_by_type(fields, miner_key) ||
        find_tx_extra_field_by_type(fields, duplicate_key, 1) ||
        !find_tx_extra_field_by_type(fields, additional) ||
        find_tx_extra_field_by_type(fields, duplicate_additional, 1) ||
        !crypto::check_key(miner_key.pub_key))
      return false;

    const auto* miner = boost::get<txout_to_tagged_key>(&tx.vout[0].target);
    if (!miner)
      return false;
    std::vector<crypto::public_key> keys{miner_key.pub_key};
    std::vector<crypto::public_key> output_keys{miner->key};
    for (size_t index = 1; index < tx.vout.size(); ++index)
    {
      const auto& payout = payouts[index - 1];
      const auto* output = boost::get<txout_to_tagged_key>(&tx.vout[index].target);
      tx_out expected;
      crypto::public_key key;
      if (!output || tx.vout[index].amount != payout.amount ||
          !make_payout_output(payout, index, height, parent, miner_key.pub_key, expected, key))
        return false;

      const auto& target = boost::get<txout_to_tagged_key>(expected.target);
      if (output->key != target.key || output->view_tag != target.view_tag ||
          std::find(output_keys.begin(), output_keys.end(), output->key) != output_keys.end())
        return false;
      keys.push_back(key);
      output_keys.push_back(output->key);
    }
    return additional.data == keys;
  }
}
