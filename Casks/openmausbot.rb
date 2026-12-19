cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.199"
  sha256 arm:   "e4c1b882c92fd94ba28ada5d277e4ad24e1ca9b9bba24ac116543fdb5a799b11",
         intel: "4768a8894c829be94fbb14395f49e47d17ef5e8cba31674ab5b93d9f4f6c25d0"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
