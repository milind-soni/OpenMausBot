cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.219"
  sha256 arm:   "abb3e699fb3c2defb2b278bac0880d6f66965ff1ccff946fc271bea982fb4846",
         intel: "5553bafb9c26db3f76ffc0636be9cfb1eaf1fe65ac87f35bfd74d1ca141128c1"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
