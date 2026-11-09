import { PickType } from '@nestjs/swagger';
import { UpdateUserDto } from './update-user.dto';

/**
 * Fields a user is allowed to change on their OWN profile.
 *
 * Deliberately an explicit allowlist rather than `UpdateUserDto` minus a few
 * keys: `roleIds`, `isActive` and especially `schoolIds` are authorisation
 * data. `schoolIds` drives `validateSchoolAccess()` in the data-collection and
 * school-monitoring modules, so accepting it here would let any authenticated
 * user grant themselves access to every school (privilege escalation).
 *
 * `email` is also excluded (security assessment): without an ownership-
 * verification flow, a self-service email change would immediately make the
 * new address the account's login identifier — usable with the OLD password.
 * Email changes are restricted to global administrators via
 * PATCH /users/:id (enforced again in UsersService.update as defence in
 * depth). `designation` follows the same administrator-only rule: it is an
 * organisational classification assigned by management, not a self-editable
 * profile preference.
 *
 * Combined with the global `forbidNonWhitelisted` ValidationPipe, sending any
 * other property to `PATCH /users/me/profile` is now rejected with a 400.
 */
export class UpdateProfileDto extends PickType(UpdateUserDto, [
  'firstName',
  'lastName',
  'phone',
  'pin',
  'base',
  'geoLocationId',
  'profilePicture',
] as const) {}
