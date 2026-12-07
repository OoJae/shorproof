// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

interface IStockMin {
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function transfer(address to, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// Phase 0 spike (testnet only, not part of the protocol): can a contract custody Robinhood
/// Stock tokens the way Pool.sol will? Checks exact-amount receipt in RAW units (balanceOf, which
/// splits never change) and withdrawal back out. Owner-only withdraw; holds test tokens only.
contract StockCustodyProbe {
    address public immutable owner;

    event Deposited(address indexed token, address indexed from, uint256 amount, uint256 received);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    constructor() {
        owner = msg.sender;
    }

    function deposit(IStockMin token, uint256 amount) external {
        uint256 before = token.balanceOf(address(this));
        require(token.transferFrom(msg.sender, address(this), amount), "transferFrom");
        uint256 received = token.balanceOf(address(this)) - before;
        require(received == amount, "fee-on-transfer");
        emit Deposited(address(token), msg.sender, amount, received);
    }

    function withdraw(IStockMin token, address to, uint256 amount) external {
        require(msg.sender == owner, "owner");
        require(token.transfer(to, amount), "transfer");
        emit Withdrawn(address(token), to, amount);
    }
}
