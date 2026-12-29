#pragma once

#include <boost/optional.hpp>

#include "cryptonote_basic/cryptonote_basic.h"

namespace cryptonote
{
  struct wheel_coinbase
  {
    std::string certificate;
    boost::optional<account_public_address> recipient;
  };

  bool wheel_rewards_active(network_type network, uint64_t height);
  bool check_wheel_certificate(const std::string& certificate, network_type network,
    uint64_t height, uint64_t timestamp, const crypto::hash& genesis, const crypto::hash& parent, account_public_address& recipient);
  bool read_wheel_certificate(const transaction& coinbase, network_type network,
    uint64_t height, uint64_t timestamp, const crypto::hash& genesis, const crypto::hash& parent, wheel_coinbase& wheel);
}
