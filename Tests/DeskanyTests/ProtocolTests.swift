import Foundation
import Testing
@testable import Deskany

@Test(arguments: ["", "12345", "1234567", "１２３４５６", "123 45", "abcdef", "12345\n"])
func rejectsMalformedCodes(_ code: String) {
    #expect(!Wire.validCode(code))
    #expect(!Wire.invitationMatches(Data(code.utf8), code: "123456"))
}

@Test func pairingRequiresMatchingCode() {
    #expect(Wire.invitationMatches(Data("123456".utf8), code: "123456"))
    #expect(!Wire.invitationMatches(Data("654321".utf8), code: "123456"))
    #expect(!Wire.invitationMatches(nil, code: "123456"))
    #expect(!Wire.invitationMatches(Data([0xff, 0xfe]), code: "123456"))
}

@Test func frameEnvelopeIsBounded() {
    #expect(!Wire.isJPEG(Data()))
    #expect(!Wire.isJPEG(Wire.acknowledgement))
    #expect(!Wire.isJPEG(Data([0xff, 0xd8, 0, 0])))
    #expect(Wire.isJPEG(Data([0xff, 0xd8, 0xff, 0xd9])))
    var oversized = Data([0xff, 0xd8])
    oversized.append(Data(repeating: 0, count: Wire.maxFrameBytes))
    oversized.append(contentsOf: [0xff, 0xd9])
    #expect(!Wire.isJPEG(oversized))
}

@MainActor @Test func stopClearsSessionState() {
    let model = SessionModel()
    model.isHosting = true
    model.code = "123456"
    model.connectedName = "Viewer"
    model.frames = 12
    model.stop()
    #expect(!model.active)
    #expect(model.code.isEmpty)
    #expect(model.connectedName == nil)
    #expect(model.frames == 0)
    #expect(model.image == nil)
}

@MainActor @Test func rejectsInvalidImagePayload() {
    #expect(Wire.decodeFrame(Data([0xff, 0xd8, 0xff, 0xd9])) == nil)
}

@Test func invitationGetsExactlyOneReply() {
    var responses = 0
    let invitation = InvitationReply { _, _ in responses += 1 }
    invitation.respond(false, session: nil)
    invitation.respond(true, session: nil)
    #expect(responses == 1)
}
